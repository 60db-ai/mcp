/**
 * Agent Builder Tools
 *
 * Draft a voice agent with AI from a plain-words description, pasted text,
 * a website and up to 5 documents:
 *   - Start a draft (multipart, returns 202 with a draft id)
 *   - Poll the draft; when ready it holds a full create-agent payload
 *
 * Backend routes (base /agents/builder):
 *   POST /drafts            multipart: description, direction, language, text,
 *                           website_url, files (<=5, 20 MB each)
 *   GET  /drafts/:draftId
 *
 * Free of credits, but each draft spends a model call, so there is a low
 * per-user rate limit (about 5/min) and a daily per-workspace cap.
 * Local file paths are read only when allowLocalFiles is true (stdio); the
 * hosted server rejects them.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "fs";
import path from "path";
import FormData from "form-data";
import {
  AgentsBuilderCreateDraftSchema,
  AgentsBuilderGetDraftSchema,
  AgentsBuilderCreateDraftParams,
  AgentsBuilderGetDraftParams,
} from "../schemas/index.js";
import { AGENT_BUILDER_MAX_FILE_BYTES, AGENT_BUILDER_EXTENSIONS } from "../constants.js";
import { getApiClient } from "../services/api-client.js";
import { formatErrorMessage, truncateIfNeeded } from "../services/response-formatter.js";
import { ResponseFormat, ApiError, RateLimitError } from "../types/index.js";

// ─ Local helpers ───────────────────────────────────────────

function respond(markdown: string, json: unknown, format: ResponseFormat) {
  const body = format === ResponseFormat.JSON ? JSON.stringify(json, null, 2) : markdown;
  const { content } = truncateIfNeeded(body, format === ResponseFormat.JSON);
  return { content: [{ type: "text" as const, text: content }] };
}

function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

const ERROR_HINTS: Record<string, string> = {
  POLICY_DENY: "The workspace's plan or your role does not allow creating agents. Upgrade in the 60db app (Billing) or ask a workspace admin.",
  RATE_LIMITED: "Too many agent drafts started in the last minute. Wait a moment and try again.",
  AGENT_BUILDER_DAILY_LIMIT: "The workspace reached today's limit for building agents with AI. Try again tomorrow.",
  AGENT_BUILDER_UNAVAILABLE: "The AI agent builder is not available right now. Try again later.",
  UNSUPPORTED_FILE_TYPE: "A document type or its content is not supported (pdf, doc, docx, txt, md, rtf, html, htm, csv, xlsx, pptx).",
  DRAFT_NOT_FOUND: "Draft not found or expired (drafts last 24 hours). Start a new one with sixtydb_agents_builder_create_draft.",
};

const CODE_SUFFIX = /\(code: ([A-Z_]+)\)\s*$/;

function handleBuilderError(error: unknown): ReturnType<typeof errorResult> {
  const err = error as Error;
  if (err instanceof RateLimitError) {
    return errorResult(`**Error**: ${ERROR_HINTS.RATE_LIMITED}` + (err.retryAfter ? ` Retry after ${err.retryAfter}s.` : ""));
  }
  if (err instanceof ApiError) {
    const details = err.details as { code?: string; field?: string } | undefined;
    const code = details?.code || CODE_SUFFIX.exec(err.message)?.[1];
    const message = err.message.replace(CODE_SUFFIX, "").trim();
    if (code === "VALIDATION_ERROR") {
      const field = details?.field;
      return errorResult(`**Validation error**${field ? ` on \`${field}\`` : ""}: ${message}\n\nFix the value and retry.`);
    }
    if (code && ERROR_HINTS[code]) {
      return errorResult(`**Error** (${code}): ${message}\n\n${ERROR_HINTS[code]}`);
    }
    if (err.statusCode === 403) {
      return errorResult(`**Error** (403): ${message}\n\n${ERROR_HINTS.POLICY_DENY}`);
    }
    if (code) return errorResult(`**Error** (${code}): ${message}`);
  }
  return errorResult(formatErrorMessage(err));
}

function jsonBlock(label: string, value: unknown): string {
  return value == null ? "" : `\n\n**${label}**:\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

export interface AgentBuilderToolOptions {
  /**
   * Allow reading documents from the MCP host's local filesystem. True for
   * stdio; MUST be false on the hosted server.
   */
  allowLocalFiles?: boolean;
}

/** Check one local file; returns an error message, or null when it can be uploaded. */
function checkLocalFile(absPath: string): string | null {
  if (!fs.existsSync(absPath)) return `File not found at path \`${absPath}\`. Provide absolute paths on the local filesystem.`;
  const stats = fs.statSync(absPath);
  if (!stats.isFile()) return `\`${absPath}\` is not a regular file.`;
  if (stats.size > AGENT_BUILDER_MAX_FILE_BYTES) {
    return `\`${path.basename(absPath)}\` is ${(stats.size / 1024 / 1024).toFixed(1)} MB; the limit is ${AGENT_BUILDER_MAX_FILE_BYTES / 1024 / 1024} MB per file.`;
  }
  const ext = path.extname(absPath).slice(1).toLowerCase();
  if (!(AGENT_BUILDER_EXTENSIONS as readonly string[]).includes(ext)) {
    return `\`${path.basename(absPath)}\`: .${ext || "(none)"} is not supported. Use ${AGENT_BUILDER_EXTENSIONS.join(", ")}.`;
  }
  return null;
}

// ─ Tool registration ──────────────────────────────────────

export function registerAgentBuilderTools(server: McpServer, options: AgentBuilderToolOptions = {}): void {
  const { allowLocalFiles = true } = options;
  const api = () => getApiClient();

  // ── sixtydb_agents_builder_create_draft ────────────────
  server.registerTool(
    "sixtydb_agents_builder_create_draft",
    {
      title: "Build an agent draft with AI",
      description: `Start an AI-built draft of a voice agent from your description, optional pasted text, a website and up to 5 documents. **Free of credits** (it spends a model call, so it is rate limited to about 5 per minute and capped per workspace per day).

**Params:** \`description\` (required, max 2000), \`direction\` (required: inbound or outbound), \`language\` (e.g. "en"), \`text\` (pasted facts, max 50,000 chars), \`website_url\`, \`file_paths\` (up to 5 absolute local paths: pdf, doc, docx, txt, md, rtf, html, htm, csv, xlsx, pptx; 20 MB each).${allowLocalFiles ? "" : "\n\n**Local files are not available on this hosted server**: leave out \`file_paths\` and use \`text\` or \`website_url\`."}

**Returns:** 202 with a draft \`id\`. Poll sixtydb_agents_builder_get_draft until it is ready.

Needs agent write permission and an active plan. A 403 (POLICY_DENY) means the plan or your role does not allow it. Auth: \`Authorization: Bearer <API key or JWT>\`.`,
      inputSchema: AgentsBuilderCreateDraftSchema,
      annotations: { title: "Create agent draft", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsBuilderCreateDraftParams) => {
      const paths = params.file_paths ?? [];
      if (paths.length && !allowLocalFiles) {
        return errorResult("**Error**: `file_paths` is not supported on the hosted MCP server (it cannot read your files). Paste the content into `text`, or give a public `website_url`.");
      }
      try {
        const absPaths = paths.map((p) => path.resolve(p));
        for (const p of absPaths) {
          const problem = checkLocalFile(p);
          if (problem) return errorResult(`**Error**: ${problem}`);
        }
        const form = new FormData();
        form.append("description", params.description);
        form.append("direction", params.direction);
        if (params.language) form.append("language", params.language);
        if (params.text) form.append("text", params.text);
        if (params.website_url) form.append("website_url", params.website_url);
        for (const p of absPaths) {
          form.append("files", fs.createReadStream(p), { filename: path.basename(p) });
        }
        // form-data's Node FormData is not the DOM FormData postMultipart expects, so post via axios (as memory.ts does).
        const posted = await api().getAxiosInstance().post<any>("/agents/builder/drafts", form, {
          headers: form.getHeaders(),
          timeout: 120_000,
          maxContentLength: 200 * 1024 * 1024,
          maxBodyLength: 200 * 1024 * 1024,
        });
        const res = posted.data;
        const d = res.data || res;
        return respond(
          `**Draft started**: \`${d.id}\` (status: ${d.status})\n\nPoll with sixtydb_agents_builder_get_draft (\`draft_id: ${d.id}\`) until it is ready.`,
          res, params.response_format
        );
      } catch (error) {
        return handleBuilderError(error);
      }
    }
  );

  // ── sixtydb_agents_builder_get_draft ───────────────────
  server.registerTool(
    "sixtydb_agents_builder_get_draft",
    {
      title: "Get an agent draft",
      description: `Check a draft started with sixtydb_agents_builder_create_draft. While it is building, poll every few seconds.

**When ready** it returns the full create-agent payload (plus the chosen voice), \`warnings\`, \`suggestions\` and \`sources\`. Create the agent by passing that payload to sixtydb_agents_create. If it failed, an \`error\` explains why. **Drafts expire after 24 hours.**

Needs agent write permission and an active plan.`,
      inputSchema: AgentsBuilderGetDraftSchema,
      annotations: { title: "Get agent draft", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsBuilderGetDraftParams) => {
      try {
        const res = await api().get<any>(`/agents/builder/drafts/${params.draft_id}`);
        const d = res.data || res;
        let md = `**Draft** \`${d.id ?? params.draft_id}\`: ${d.status}`;
        if (d.status === "failed") {
          md += `\n\n**Error**${d.error?.code ? ` (${d.error.code})` : ""}: ${d.error?.message ?? "The draft could not be built."}`;
        } else if (d.status === "ready") {
          md += `\n\nReady. Pass \`draft\` below to sixtydb_agents_create.` +
            jsonBlock("Draft", d.draft) + jsonBlock("Warnings", d.warnings) + jsonBlock("Suggestions", d.suggestions) + jsonBlock("Sources", d.sources);
        } else {
          md += `\n\nStill building. Poll again in a few seconds.`;
        }
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleBuilderError(error);
      }
    }
  );
}
