/**
 * Agent Integration Tools
 *
 * Third-party connections (Slack, Google Sheets, webhooks, MCP servers, ...)
 * whose tools voice agents can call mid-call:
 *   - Catalog of providers, list of this workspace's connections
 *   - Connect, update, remove, test a connection; rotate a webhook signing secret
 *   - List a connection's tools, assign them to agents, run one action directly
 *   - OAuth start (returns a browser URL) and "request a new integration"
 *
 * Backend routes (base /agents/integrations):
 *   GET  /catalog   GET  /   POST /   PATCH|DELETE /:id
 *   POST /:id/test  POST /:id/rotate-secret  GET /:id/tools
 *   PUT  /:id/agents  POST /:id/actions/:action
 *   POST /oauth/start  POST /requests
 * Google Sheets tab/column pickers and the Google Drive picker are
 * browser-only and not exposed here.
 *
 * Safety rules enforced here:
 *   - Remove, rotate-secret and run-action need confirm:true (destructive, or
 *     they act live on a third-party system).
 *   - Secrets are never returned by the API; a rotated signing secret is shown
 *     once, with a warning.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  AgentsIntegrationsSimpleSchema,
  AgentsIntegrationIdSchema,
  AgentsIntegrationConfirmIdSchema,
  AgentsIntegrationsConnectSchema,
  AgentsIntegrationsUpdateSchema,
  AgentsIntegrationsAssignAgentsSchema,
  AgentsIntegrationsRunActionSchema,
  AgentsIntegrationsOauthStartSchema,
  AgentsIntegrationsRequestSchema,
  AgentsIntegrationsSimpleParams,
  AgentsIntegrationIdParams,
  AgentsIntegrationConfirmIdParams,
  AgentsIntegrationsConnectParams,
  AgentsIntegrationsUpdateParams,
  AgentsIntegrationsAssignAgentsParams,
  AgentsIntegrationsRunActionParams,
  AgentsIntegrationsOauthStartParams,
  AgentsIntegrationsRequestParams,
} from "../schemas/index.js";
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
  POLICY_DENY: "The workspace's plan or your role does not allow this. Reads need a Pro or Business plan, changes need an active plan. Upgrade in the 60db app (Billing) or ask a workspace admin.",
  RATE_LIMITED: "Too many requests right now. Wait a moment and try again.",
  AGENT_TOOL_LIMIT: "An agent would end up with more than 16 tools. Remove some tools from that agent or list fewer tools for it.",
  INTEGRATION_TOOL_NOT_FOUND: "A listed tool does not exist on this connection. Use sixtydb_agents_integrations_list_tools for valid names.",
  AGENT_NOT_FOUND: "Agent not found. Use sixtydb_agents_list to see valid agent IDs.",
  INTEGRATION_NOT_FOUND: "Connection not found. Use sixtydb_agents_integrations_list to see valid IDs.",
  INTEGRATION_PROVIDER_NOT_FOUND: "Unknown provider. Use sixtydb_agents_integrations_catalog for valid provider keys.",
  INTEGRATION_PROVIDER_REMOVED: "This connection's provider is no longer offered. Remove the connection and connect a supported one.",
  INTEGRATION_ACTION_NOT_FOUND: "That action does not exist on this connection. Use sixtydb_agents_integrations_list_tools.",
  INTEGRATION_BAD_ARGUMENTS: "The action's arguments are wrong. Check the tool's parameters with sixtydb_agents_integrations_list_tools.",
  ARGUMENTS_TOO_LARGE: "The arguments are larger than 8 KB. Send less data.",
  INTEGRATION_TIMEOUT: "The provider did not answer within 15 seconds. Try again later.",
  INTEGRATION_NO_SIGNING_SECRET: "Only custom webhook connections have a signing secret.",
};

const CODE_SUFFIX = /\(code: ([A-Z_]+)\)\s*$/;

/**
 * Map backend `code` (ApiError.details.code, or the "(code: X)" suffix the
 * api-client appends to the message) to actionable text.
 */
function handleIntegrationError(error: unknown): ReturnType<typeof errorResult> {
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
    if (err.statusCode === 502) {
      return errorResult(`**Provider failure** (502${code ? `, ${code}` : ""}): ${message}\n\nThe third-party service rejected or failed the request. Check the connection with sixtydb_agents_integrations_test.`);
    }
    if (code) return errorResult(`**Error** (${code}): ${message}`);
  }
  return errorResult(formatErrorMessage(err));
}

function fmtRow(obj: Record<string, unknown>): string {
  return Object.entries(obj)
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `- **${k}**: ${typeof v === "object" ? JSON.stringify(v) : v}`)
    .join("\n");
}

function jsonBlock(label: string, value: unknown): string {
  return value == null ? "" : `\n\n**${label}**:\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

function connectionLine(c: any): string {
  return `- \`${c.id}\` **${c.name}** (${c.provider})` + (c.status ? `, ${c.status}` : "") +
    (c.agents_count != null ? `, used by ${c.agents_count} agent(s)` : "");
}

function confirmNeeded(what: string, consequences: string[]) {
  return errorResult(
    `**Confirmation required - nothing was done.**\n\n${what} will:\n` +
    consequences.map((c) => `- ${c}`).join("\n") +
    `\n\nCall this tool again with \`confirm: true\` to proceed.`
  );
}

const PLAN_NOTE = `Plan-gated: reads need a Pro or Business plan, changes need an active plan. A 403 (code POLICY_DENY) means the plan or your role does not allow it. A 429 is the per-user rate limit: wait and retry. Auth: \`Authorization: Bearer <API key or JWT>\`. Secrets are never returned.`;

const RO = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });

// ─ Tool registration ──────────────────────────────────────

export function registerAgentIntegrationsTools(server: McpServer): void {
  const api = () => getApiClient();

  // ── sixtydb_agents_integrations_catalog ────────────────
  server.registerTool(
    "sixtydb_agents_integrations_catalog",
    {
      title: "List integration providers",
      description: `List the providers a workspace can connect (key, name, auth type, the \`fields\` each needs, and its actions). Use a provider key and its field names with sixtydb_agents_integrations_connect.

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsSimpleSchema,
      annotations: RO("Integration catalog"),
    },
    async (params: AgentsIntegrationsSimpleParams) => {
      try {
        const res = await api().get<any>("/agents/integrations/catalog");
        const d = res.data || res;
        const providers: any[] = Array.isArray(d) ? d : d.providers || d.integrations || [];
        const md = providers.length
          ? `**Integration catalog** (${providers.length})\n\n` + providers.map((p) => `- \`${p.key ?? p.provider ?? p.id}\` **${p.name}**${p.description ? `: ${p.description}` : ""}`).join("\n") +
            `\n\nFull field details are in the JSON response (\`response_format: "json"\`).`
          : "**Integration catalog**" + jsonBlock("Catalog", d);
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_list ───────────────────
  server.registerTool(
    "sixtydb_agents_integrations_list",
    {
      title: "List integration connections",
      description: `List the workspace's third-party connections. Secrets are never returned (only hints).

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsSimpleSchema,
      annotations: RO("List integrations"),
    },
    async (params: AgentsIntegrationsSimpleParams) => {
      try {
        const res = await api().get<any>("/agents/integrations");
        const d = res.data || res;
        const conns: any[] = Array.isArray(d) ? d : d.connections || d.integrations || [];
        const md = `**Integration connections** (${conns.length})\n\n` +
          (conns.length ? conns.map(connectionLine).join("\n") : "_None yet. Connect one with sixtydb_agents_integrations_connect._");
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_connect ────────────────
  server.registerTool(
    "sixtydb_agents_integrations_connect",
    {
      title: "Connect an integration",
      description: `Connect a third-party provider to the workspace. The credentials are **tested live and stored encrypted**; they are never shown again.

**Params:** \`provider\` (key from sixtydb_agents_integrations_catalog), optional \`name\` (max 64; defaults to the provider name), \`fields\` (provider-specific keys and values: see the catalog for each provider's field names; text values, or JSON objects for a webhook's parameters/body template). For OAuth providers use sixtydb_agents_integrations_oauth_start instead.

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsConnectSchema,
      annotations: { title: "Connect integration", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsIntegrationsConnectParams) => {
      try {
        const { response_format, ...body } = params;
        const res = await api().post<any>("/agents/integrations", body, { "x-60db-client": "mcp" });
        const c = res.data || res;
        return respond(`**Integration connected**\n\n${connectionLine(c)}\n\nSee its tools with sixtydb_agents_integrations_list_tools, then give them to agents with sixtydb_agents_integrations_assign_agents.`, res, response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_update ─────────────────
  server.registerTool(
    "sixtydb_agents_integrations_update",
    {
      title: "Update an integration",
      description: `Rename a connection and/or change its \`fields\` (at least one). Agents using it get their runtime copy refreshed.

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsUpdateSchema,
      annotations: { title: "Update integration", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsIntegrationsUpdateParams) => {
      try {
        const { id, response_format, ...body } = params;
        if (Object.keys(body).length === 0) {
          return errorResult("**Nothing to update**: pass `name` and/or `fields`.");
        }
        const res = await api().patch<any>(`/agents/integrations/${id}`, body);
        return respond(`**Integration updated**\n\n${connectionLine(res.data || res)}`, res, response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_remove ─────────────────
  server.registerTool(
    "sixtydb_agents_integrations_remove",
    {
      title: "Remove an integration",
      description: `Delete a connection permanently. Agents using its tools lose them.
- \`confirm\` (boolean, default false): **Without \`confirm: true\` this tool does nothing and only explains the consequence.**

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationConfirmIdSchema,
      annotations: { title: "Remove integration", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsIntegrationConfirmIdParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Removing connection \`${params.id}\``, [
          "delete the stored credentials permanently",
          "remove this connection's tools from every agent that uses them",
        ]);
      }
      try {
        const res = await api().delete<any>(`/agents/integrations/${params.id}`);
        const d = res.data || res;
        return respond(`**Integration removed**: \`${params.id}\` (${d.agents_updated ?? 0} agent(s) updated)`, res, params.response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_test ───────────────────
  server.registerTool(
    "sixtydb_agents_integrations_test",
    {
      title: "Test an integration",
      description: `Check a connection's credentials by calling the provider. Reaches out to the third-party service but changes nothing.

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationIdSchema,
      annotations: { title: "Test integration", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsIntegrationIdParams) => {
      try {
        const res = await api().post<any>(`/agents/integrations/${params.id}/test`, {}, { "x-60db-client": "mcp" });
        const d = res.data || res;
        return respond(`**Integration test** for \`${params.id}\`\n${fmtRow(Object.fromEntries(Object.entries(d).filter(([, v]) => typeof v !== "object")))}` + jsonBlock("Details", d), res, params.response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_rotate_secret ──────────
  server.registerTool(
    "sixtydb_agents_integrations_rotate_secret",
    {
      title: "Rotate a webhook signing secret",
      description: `Create a new signing secret for a **custom webhook** connection. The **old secret stops working immediately**; update your receiving server with the new one. The new secret is returned **only once**.
- \`confirm\` (boolean, default false): **Without \`confirm: true\` this tool does nothing and only explains the consequence.**

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationConfirmIdSchema,
      annotations: { title: "Rotate signing secret", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsIntegrationConfirmIdParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Rotating the signing secret of connection \`${params.id}\``, [
          "make the current secret stop working immediately (your server will reject signed requests until updated)",
          "return the new secret once; it cannot be retrieved again",
        ]);
      }
      try {
        const res = await api().post<any>(`/agents/integrations/${params.id}/rotate-secret`, {}, { "x-60db-client": "mcp" });
        const d = res.data || res;
        let md = `**Signing secret rotated** for \`${params.id}\``;
        if (d.signing_secret) {
          md += `\n\n**WARNING: signing_secret (shown once, store it now)**: \`${d.signing_secret}\`\n` +
            `It cannot be retrieved again; if lost, rotate again.`;
        }
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_list_tools ─────────────
  server.registerTool(
    "sixtydb_agents_integrations_list_tools",
    {
      title: "List an integration's tools",
      description: `List the tools/actions a connection offers (curated actions, or an MCP server's live list). Use a tool name in sixtydb_agents_integrations_assign_agents, in an agent's \`integration_tools\`, or as \`action\` in sixtydb_agents_integrations_run_action.

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationIdSchema,
      annotations: RO("List integration tools"),
    },
    async (params: AgentsIntegrationIdParams) => {
      try {
        const res = await api().get<any>(`/agents/integrations/${params.id}/tools`);
        const d = res.data || res;
        const tools: any[] = Array.isArray(d) ? d : d.tools || [];
        const md = `**Tools** of \`${params.id}\` (${tools.length})\n\n` +
          (tools.length ? tools.map((t) => `- \`${t.name}\`${t.description ? `: ${t.description}` : ""}`).join("\n") : "_No tools._");
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_assign_agents ──────────
  server.registerTool(
    "sixtydb_agents_integrations_assign_agents",
    {
      title: "Assign an integration's tools to agents",
      description: `Set exactly which agents hold this connection's tools. Body: \`agents: [{agent_id, tools?: string[] (max 16)}]\` (1-200 agents).

**Replace semantics:** each listed agent gets exactly the listed tools of this connection; an agent you omit, or list with empty \`tools\`, **loses** this connection's tools. Other connections' tools are untouched.

**Errors:** 422 AGENT_TOOL_LIMIT (an agent would exceed 16 tools) / INTEGRATION_TOOL_NOT_FOUND; 404 AGENT_NOT_FOUND / INTEGRATION_NOT_FOUND.

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsAssignAgentsSchema,
      annotations: { title: "Assign integration agents", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsIntegrationsAssignAgentsParams) => {
      try {
        const { id, response_format, ...body } = params;
        const res = await api().put<any>(`/agents/integrations/${id}/agents`, body);
        return respond(`**Assignment saved** for \`${id}\` (${params.agents.length} agent(s) listed)` + jsonBlock("Result", res.data || res), res, response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_run_action ─────────────
  server.registerTool(
    "sixtydb_agents_integrations_run_action",
    {
      title: "Run an integration action",
      description: `Run one action of a connection right now, the same way an agent would during a call. **It acts live on the third-party system and may write** (send a message, open a ticket, add a row).

**Params:** \`id\`, \`action\` (max 64, from sixtydb_agents_integrations_list_tools), \`arguments\` (object, max 8 KB).
- \`confirm\` (boolean, default false): **Without \`confirm: true\` this tool runs nothing and only explains the consequence.**

15 second budget; the result is capped at about 16 KB. **Errors:** 422 INTEGRATION_BAD_ARGUMENTS / INTEGRATION_PROVIDER_REMOVED; 413 ARGUMENTS_TOO_LARGE; 404 INTEGRATION_NOT_FOUND / INTEGRATION_ACTION_NOT_FOUND; 502 provider failure; 504 INTEGRATION_TIMEOUT.

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsRunActionSchema,
      annotations: { title: "Run integration action", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsIntegrationsRunActionParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Running action \`${params.action}\` on connection \`${params.id}\``, [
          "call the real third-party service with your arguments",
          "possibly change data there (send a message, create a record) and it cannot be undone from here",
        ]);
      }
      try {
        const body = { arguments: params.arguments ?? {} };
        const res = await api().post<any>(`/agents/integrations/${params.id}/actions/${encodeURIComponent(params.action)}`, body, { "x-60db-client": "mcp" });
        const d = res.data || res;
        return respond(`**Action \`${params.action}\` ran**` + jsonBlock("Result", d.result ?? d), res, params.response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_oauth_start ────────────
  server.registerTool(
    "sixtydb_agents_integrations_oauth_start",
    {
      title: "Start an OAuth connection",
      description: `Begin "Connect with <provider>" for an OAuth provider. Returns a \`url\` that **must be opened in a browser** to sign in and approve. The callback is browser-only (it relies on a state cookie), so this MCP tool **cannot complete the connection itself**: after the user finishes in the browser, check sixtydb_agents_integrations_list.

**Params:** \`provider\`, optional \`name\`, \`connection_id\` (re-authorize an existing one), \`fields\` (provider fields needed before sign-in, text max 256 chars).

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsOauthStartSchema,
      annotations: { title: "Start OAuth", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsIntegrationsOauthStartParams) => {
      try {
        const { response_format, ...body } = params;
        const res = await api().post<any>("/agents/integrations/oauth/start", body, { "x-60db-client": "mcp" });
        const d = res.data || res;
        return respond(`**OAuth started** for \`${params.provider}\`\n\nOpen this URL in a browser to finish connecting:\n${d.url}\n\nThen confirm with sixtydb_agents_integrations_list.`, res, response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );

  // ── sixtydb_agents_integrations_request ────────────────
  server.registerTool(
    "sixtydb_agents_integrations_request",
    {
      title: "Request a new integration",
      description: `Ask 60db to add an integration that is not in the catalog. Queues a request for review; nothing is connected.

**Params:** \`name\` (max 120), optional \`details\` (max 2000).

${PLAN_NOTE}`,
      inputSchema: AgentsIntegrationsRequestSchema,
      annotations: { title: "Request integration", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsIntegrationsRequestParams) => {
      try {
        const { response_format, ...body } = params;
        const res = await api().post<any>("/agents/integrations/requests", body, { "x-60db-client": "mcp" });
        return respond(`**Integration requested**: ${params.name}\n\nIt is queued for review.`, res, response_format);
      } catch (error) {
        return handleIntegrationError(error);
      }
    }
  );
}
