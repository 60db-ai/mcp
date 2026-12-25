/**
 * Dubbing Tools
 *
 * Dub audio/video into another language (or re-voice it) with the studio
 * pipeline:
 *   - Catalog: languages, voices
 *   - Preflight: analyze a source URL for speakers (poll-based)
 *   - Jobs: create (URL or upload), list, get, retry, delete
 *   - Output: download URL (dubbed or original)
 *   - Editing: list chunks, regenerate one line, edit segments and re-render
 *
 * Backend routes (base /dubbing):
 *   GET  /languages            GET  /voices?language=
 *   POST /analyze              GET  /analyze/:id
 *   POST /  (multipart file OR source_url)      GET /       GET /:id
 *   GET  /:id/download?file=source              GET /:id/chunks
 *   GET  /:id/chunks/regenerations              POST /:id/chunks/:segIndex/regenerate
 *   PUT  /:id/segments         POST /:id/retry  DELETE /:id
 *   (GET /file/:id is an unauthenticated signed-URL endpoint and is not exposed)
 *
 * Safety rules enforced here:
 *   - Creating, regenerating a line, re-rendering edited segments and retrying
 *     all spend credits and need confirm:true. Delete is destructive and too.
 *   - Local file paths are read only when allowLocalFiles is true (stdio); the
 *     hosted server rejects them.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "fs";
import path from "path";
import FormData from "form-data";
import {
  DubbingListLanguagesSchema,
  DubbingListVoicesSchema,
  DubbingAnalyzeSchema,
  DubbingGetAnalysisSchema,
  DubbingCreateSchema,
  DubbingListSchema,
  DubbingJobSchema,
  DubbingGetDownloadUrlSchema,
  DubbingRegenerateChunkSchema,
  DubbingUpdateSegmentsSchema,
  DubbingRetrySchema,
  DubbingDeleteSchema,
  DubbingListLanguagesParams,
  DubbingListVoicesParams,
  DubbingAnalyzeParams,
  DubbingGetAnalysisParams,
  DubbingCreateParams,
  DubbingListParams,
  DubbingJobParams,
  DubbingGetDownloadUrlParams,
  DubbingRegenerateChunkParams,
  DubbingUpdateSegmentsParams,
  DubbingRetryParams,
  DubbingDeleteParams,
} from "../schemas/index.js";
import { DUBBING_MAX_FILE_BYTES, DUBBING_MIME_BY_EXTENSION } from "../constants.js";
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
  INSUFFICIENT_CREDITS: "Not enough credits. Top up or upgrade in the 60db app (Billing).",
  RATE_LIMITED: "Too many requests right now. Wait a moment and try again.",
  POLICY_DENY: "Your role or plan does not allow this. Ask a workspace admin or upgrade in the 60db app (Billing).",
};

const CODE_SUFFIX = /\(code: ([A-Z_]+)\)\s*$/;

/**
 * Map backend `code` (ApiError.details.code, or the "(code: X)" suffix the
 * api-client appends to the message) and common statuses to actionable text.
 */
function handleDubbingError(error: unknown): ReturnType<typeof errorResult> {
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
    if (err.statusCode === 402) {
      return errorResult(`**Error** (402): ${message}\n\n${ERROR_HINTS.INSUFFICIENT_CREDITS}`);
    }
    if (err.statusCode === 409 && /confirm_cost/.test(message)) {
      return errorResult(`**Confirmation needed** (409): ${message}\n\nCall sixtydb_dubbing_create again with \`confirm_cost: true\` (and \`confirm: true\`) to accept the estimate.`);
    }
    if (err.statusCode === 403) {
      return errorResult(`**Error** (403): ${message}\n\n${ERROR_HINTS.POLICY_DENY}`);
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

/** Scalar fields as rows; nested objects are left to the JSON block. */
function scalarRows(d: Record<string, any>): string {
  return fmtRow(Object.fromEntries(Object.entries(d).filter(([, v]) => v == null || typeof v !== "object")));
}

function jsonBlock(label: string, value: unknown): string {
  return value == null ? "" : `\n\n**${label}**:\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

function confirmNeeded(what: string, consequences: string[]) {
  return errorResult(
    `**Confirmation required - nothing was changed.**\n\n${what} will:\n` +
    consequences.map((c) => `- ${c}`).join("\n") +
    `\n\nCall this tool again with \`confirm: true\` to proceed.`
  );
}

function jobSummary(j: any): string {
  const lang = j.source_language || j.detected_language;
  return `- \`${j.id}\` **${j.status}**` +
    (j.target_language ? `, ${lang ? `${lang} -> ` : "-> "}${j.target_language}` : "") +
    (j.source_filename || j.source_url ? `, ${j.source_filename || j.source_url}` : "") +
    (j.created_at ? `, ${j.created_at}` : "");
}

const AUTH_NOTE = `Auth: \`Authorization: Bearer <API key or JWT>\` (both work, same as speech-to-text and text-to-speech). Jobs are private to the user who created them.`;

export interface DubbingToolOptions {
  /**
   * Allow reading media from the MCP host's local filesystem. True for stdio;
   * MUST be false on the hosted server.
   */
  allowLocalFiles?: boolean;
}

/** Check one local media file; returns an error message, or null when it can be uploaded. */
function checkLocalFile(absPath: string): string | null {
  if (!fs.existsSync(absPath)) return `File not found at path \`${absPath}\`. Provide an absolute path on the local filesystem.`;
  const stats = fs.statSync(absPath);
  if (!stats.isFile()) return `\`${absPath}\` is not a regular file.`;
  if (stats.size > DUBBING_MAX_FILE_BYTES) {
    return `\`${path.basename(absPath)}\` is ${(stats.size / 1024 / 1024).toFixed(1)} MB; the limit is ${DUBBING_MAX_FILE_BYTES / 1024 / 1024} MB.`;
  }
  const ext = path.extname(absPath).slice(1).toLowerCase();
  if (!DUBBING_MIME_BY_EXTENSION[ext]) {
    return `\`${path.basename(absPath)}\`: .${ext || "(none)"} is not supported. Use ${Object.keys(DUBBING_MIME_BY_EXTENSION).join(", ")}.`;
  }
  return null;
}

// ─ Tool registration ──────────────────────────────────────

export function registerDubbingTools(server: McpServer, options: DubbingToolOptions = {}): void {
  const { allowLocalFiles = true } = options;
  const api = () => getApiClient();

  // ── sixtydb_dubbing_list_languages ─────────────────────
  server.registerTool(
    "sixtydb_dubbing_list_languages",
    {
      title: "List dubbing languages",
      description: `List the target languages supported for dubbing. Use a code from here as \`target_language\` in sixtydb_dubbing_create.

${AUTH_NOTE}`,
      inputSchema: DubbingListLanguagesSchema,
      annotations: { title: "List dubbing languages", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingListLanguagesParams) => {
      try {
        const res = await api().get<any>("/dubbing/languages");
        const langs: any[] = res.languages || res.data?.languages || (Array.isArray(res.data) ? res.data : []);
        const md = `**Dubbing languages** (${langs.length})\n\n` + (langs.length
          ? langs.map((l) => (typeof l === "string" ? `- \`${l}\`` : `- \`${l.code ?? l.id ?? l.language}\` ${l.name ?? l.label ?? ""}`.trimEnd())).join("\n")
          : "_No languages returned._");
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_list_voices ────────────────────────
  server.registerTool(
    "sixtydb_dubbing_list_voices",
    {
      title: "List dubbing voices",
      description: `List voices you can dub with, optionally for one language. Use a voice id as \`voice_id\` in sixtydb_dubbing_create.

**Params:** \`language\` (optional language code).

${AUTH_NOTE}`,
      inputSchema: DubbingListVoicesSchema,
      annotations: { title: "List dubbing voices", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingListVoicesParams) => {
      try {
        const res = await api().get<any>("/dubbing/voices", params.language ? { language: params.language } : undefined);
        const voices: any[] = res.voices || res.data?.voices || (Array.isArray(res.data) ? res.data : []);
        const md = `**Dubbing voices** (${voices.length})\n\n` + (voices.length
          ? voices.map((v) => `- \`${v.voice_id ?? v.id ?? v.hash_id}\` ${v.name ?? ""}${v.language ? ` (${v.language})` : ""}`.trimEnd()).join("\n")
          : "_No voices returned._");
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_analyze ────────────────────────────
  server.registerTool(
    "sixtydb_dubbing_analyze",
    {
      title: "Analyze a dubbing source",
      description: `Preflight a media URL before dubbing: detects the source language and speakers (diarized transcript) so you can map voices per speaker. Needs a small credit balance. Takes a **URL only** (no file upload).

**Params:** \`source_url\` (public direct-file or video-platform URL).

**Returns:** 202 with an analysis \`id\` to poll with sixtydb_dubbing_get_analysis. A very long source skips detection and returns \`status: long_video\` right away with its duration and \`estimated_cost\`. Pass the finished analysis \`id\` as \`analysis_id\` to sixtydb_dubbing_create (same URL) so the transcript is reused.

${AUTH_NOTE}`,
      inputSchema: DubbingAnalyzeSchema,
      annotations: { title: "Analyze dubbing source", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: DubbingAnalyzeParams) => {
      try {
        const res = await api().post<any>("/dubbing/analyze", { source_url: params.source_url }, { "x-60db-client": "mcp" });
        const a = res.analysis || res.data || res;
        const next = a.status === "long_video"
          ? "Long source: it is dubbed in windows and skips speaker detection. Create the job with sixtydb_dubbing_create (the estimate needs `confirm_cost: true`)."
          : `Poll with sixtydb_dubbing_get_analysis (\`id: ${a.id}\`) until it is done.`;
        return respond(`**Analysis started**\n${scalarRows(a)}\n\n${next}` + jsonBlock("Details", a), res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_get_analysis ───────────────────────
  server.registerTool(
    "sixtydb_dubbing_get_analysis",
    {
      title: "Get a dubbing analysis",
      description: `Check an analysis started with sixtydb_dubbing_analyze: status, detected language and a speaker summary. **Poll every few seconds** until it is finished.

Analyses are held in memory only: a 404 can also mean the server restarted, so just start a new one.

${AUTH_NOTE}`,
      inputSchema: DubbingGetAnalysisSchema,
      annotations: { title: "Get dubbing analysis", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingGetAnalysisParams) => {
      try {
        const res = await api().get<any>(`/dubbing/analyze/${encodeURIComponent(params.id)}`);
        const a = res.analysis || res.data || res;
        const md = `### Analysis \`${params.id}\`\n${scalarRows(a)}` +
          jsonBlock("Details", Object.fromEntries(Object.entries(a).filter(([, v]) => v != null && typeof v === "object")));
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_create ─────────────────────────────
  server.registerTool(
    "sixtydb_dubbing_create",
    {
      title: "Create a dubbing job",
      description: `Start a dubbing job. **This spends credits**, so nothing starts unless \`confirm: true\`. Takes **a source URL or a local media file (exactly one)**.

**Params:** \`target_language\` (required), \`source_url\` or \`file_path\` (mp4, webm, mov, mkv, mp3, wav, ogg, flac, m4a; max 500 MB), \`source_language\` (omit to auto-detect), \`voice_id\`, \`mode\` ("dub" default, or "revoice" which keeps the language and needs a cloned \`voice_id\`), \`options\` (slot_fit, stability, similarity, speed, speaker_voice_map, video_sync, ...), \`analysis_id\` (from sixtydb_dubbing_analyze, URL only), \`confirm_cost\` (accept the estimate of a long source), \`confirm\`.${allowLocalFiles ? "" : "\n\n**Local files are not available on this hosted server**: use \`source_url\`."}

**Returns:** 202 with the job \`id\`. The work is queued: poll sixtydb_dubbing_get until its status is completed (or failed), then use sixtydb_dubbing_get_download_url.

${AUTH_NOTE}`,
      inputSchema: DubbingCreateSchema,
      annotations: { title: "Create dubbing job", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: DubbingCreateParams) => {
      if (!!params.source_url === !!params.file_path) {
        return errorResult("**Validation error**: give exactly one of `source_url` or `file_path`.");
      }
      if (params.file_path && !allowLocalFiles) {
        return errorResult("**Error**: `file_path` is not supported on the hosted MCP server (it cannot read your files). Host the media at a public URL and use `source_url`.");
      }
      if (params.mode === "revoice" && !params.voice_id) {
        return errorResult("**Validation error** on `voice_id`: required to re-voice.");
      }
      if (params.confirm !== true) {
        return confirmNeeded(`Dubbing ${params.source_url ?? path.basename(params.file_path!)} into \`${params.target_language}\``, [
          "queue a paid dubbing job that is charged to your workspace credits",
          params.confirm_cost ? "accept the cost estimate for a long source" : "ask for confirm_cost if the source is long (its estimate is shown first)",
        ]);
      }
      try {
        const { source_url, file_path, confirm: _confirm, response_format, options, confirm_cost, ...rest } = params;
        const fields: Record<string, string> = { target_language: rest.target_language, mode: rest.mode };
        if (rest.source_language) fields.source_language = rest.source_language;
        if (rest.voice_id) fields.voice_id = rest.voice_id;
        if (rest.analysis_id) fields.analysis_id = rest.analysis_id;
        if (confirm_cost) fields.confirm_cost = "true";

        let res: any;
        if (file_path) {
          const abs = path.resolve(file_path);
          const problem = checkLocalFile(abs);
          if (problem) return errorResult(`**Error**: ${problem}`);
          const form = new FormData();
          for (const [k, v] of Object.entries(fields)) form.append(k, v);
          if (options) form.append("options", JSON.stringify(options));
          const ext = path.extname(abs).slice(1).toLowerCase();
          form.append("file", fs.createReadStream(abs), { filename: path.basename(abs), contentType: DUBBING_MIME_BY_EXTENSION[ext] });
          // form-data's Node FormData is not the DOM FormData postMultipart expects, so post via axios (as memory.ts does).
          const posted = await api().getAxiosInstance().post<any>("/dubbing", form, {
            headers: { ...form.getHeaders(), "x-60db-client": "mcp" },
            timeout: 600_000,
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
          });
          res = posted.data;
        } else {
          const body: Record<string, unknown> = { ...fields, source_url };
          if (options) body.options = options;
          if (confirm_cost) body.confirm_cost = true;
          res = await api().post<any>("/dubbing/", body, { "x-60db-client": "mcp" });
        }
        const j = res.job || res.data?.job || res.data || res;
        return respond(
          `**Dubbing job queued**\n${scalarRows(j)}\n\nTrack it with sixtydb_dubbing_get (\`id: ${j.id}\`), polling every 10-30 s until the status is completed.` + jsonBlock("Details", j),
          res, response_format
        );
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_list ───────────────────────────────
  server.registerTool(
    "sixtydb_dubbing_list",
    {
      title: "List dubbing jobs",
      description: `List your dubbing jobs (paged), newest first, with status, languages and credits charged.

**Params:** \`limit\` (1-100, default 20), \`offset\`.

${AUTH_NOTE}`,
      inputSchema: DubbingListSchema,
      annotations: { title: "List dubbing jobs", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingListParams) => {
      try {
        const res = await api().get<any>("/dubbing/", { limit: params.limit, offset: params.offset });
        const jobs: any[] = res.jobs || res.data?.jobs || (Array.isArray(res.data) ? res.data : []);
        const more = jobs.length === params.limit ? `\n\n_There may be more: call again with \`offset: ${params.offset + params.limit}\`._` : "";
        const md = `**Dubbing jobs** (${jobs.length})\n\n` +
          (jobs.length ? jobs.map(jobSummary).join("\n") : "_No dubbing jobs. Start one with sixtydb_dubbing_create._") + more;
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_get ────────────────────────────────
  server.registerTool(
    "sixtydb_dubbing_get",
    {
      title: "Get a dubbing job",
      description: `Get one dubbing job: status, progress (chunks done/total and percent for long jobs), credits charged, error, and the source and translated segments.

**Poll every 10-30 seconds** until \`status\` is completed or failed. When completed, call sixtydb_dubbing_get_download_url. When failed, see \`error\` and consider sixtydb_dubbing_retry.

${AUTH_NOTE}`,
      inputSchema: DubbingJobSchema,
      annotations: { title: "Get dubbing job", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingJobParams) => {
      try {
        const res = await api().get<any>(`/dubbing/${encodeURIComponent(params.id)}`);
        const j = res.job || res.data?.job || res.data || res;
        const p = j.progress;
        const progress = p ? `\n- **progress**: ${p.mode}, ${p.chunks_done}/${p.chunks_total} chunks${p.percent != null ? ` (${p.percent}%)` : ""}` : "";
        const next = j.status === "completed" ? "\n\nDone. Get the file with sixtydb_dubbing_get_download_url."
          : j.status === "failed" ? "\n\nFailed. Retry with sixtydb_dubbing_retry."
          : "\n\nStill running. Poll again in 10-30 s.";
        const md = `### Dubbing job \`${params.id}\`\n${scalarRows(j)}${progress}${next}` +
          jsonBlock("Details", Object.fromEntries(Object.entries(j).filter(([k, v]) => v != null && typeof v === "object" && k !== "progress")));
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_get_download_url ───────────────────
  server.registerTool(
    "sixtydb_dubbing_get_download_url",
    {
      title: "Get a dubbing download URL",
      description: `Get a time-limited (1 hour) signed URL for the dubbed file, or for the retained original media with \`file: "source"\`. The file itself is not returned: open or download the URL.

The dubbed file needs the job to be completed (otherwise 409: keep polling sixtydb_dubbing_get).

${AUTH_NOTE}`,
      inputSchema: DubbingGetDownloadUrlSchema,
      annotations: { title: "Get dubbing download URL", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingGetDownloadUrlParams) => {
      try {
        const res = await api().get<any>(`/dubbing/${encodeURIComponent(params.id)}/download`, params.file === "source" ? { file: "source" } : undefined);
        const d = res.data && typeof res.data === "object" ? res.data : res;
        const md = d.download_url
          ? `**Download URL** (${params.file}${d.format ? `, ${d.format}` : ""}, expires in ${d.expires_in ?? 3600}s):\n${d.download_url}`
          : `No download URL returned.` + jsonBlock("Response", res);
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_list_chunks ────────────────────────
  server.registerTool(
    "sixtydb_dubbing_list_chunks",
    {
      title: "List dubbing chunks",
      description: `List the chunk manifest of a completed video-sync dub: each line with its timing and a 1-hour \`preview_url\` to play it. Use a chunk's index with sixtydb_dubbing_regenerate_chunk.

Returns 404 when the job is not completed or has no manifest (classic slot-fit dubs).

${AUTH_NOTE}`,
      inputSchema: DubbingJobSchema,
      annotations: { title: "List dubbing chunks", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingJobParams) => {
      try {
        const res = await api().get<any>(`/dubbing/${encodeURIComponent(params.id)}/chunks`);
        const chunks: any[] = res.chunks || res.data?.chunks || [];
        const md = `**Chunks** (${chunks.length}${res.total_sec != null ? `, ${res.total_sec}s total` : ""})` +
          (chunks.length ? jsonBlock("Chunks", chunks) : "\n\n_No chunks._");
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_list_chunk_regenerations ───────────
  server.registerTool(
    "sixtydb_dubbing_list_chunk_regenerations",
    {
      title: "Get chunk regeneration status",
      description: `Get the current or last line-regeneration state of a job (\`segment_index\`, \`status\`, \`error\`), or null if none. **Poll** after sixtydb_dubbing_regenerate_chunk until it finishes.

${AUTH_NOTE}`,
      inputSchema: DubbingJobSchema,
      annotations: { title: "Chunk regeneration status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: DubbingJobParams) => {
      try {
        const res = await api().get<any>(`/dubbing/${encodeURIComponent(params.id)}/chunks/regenerations`);
        const r = res.regeneration ?? res.data?.regeneration ?? null;
        const md = r ? `**Regeneration**` + jsonBlock("State", r) : "_No regeneration has been started for this job._";
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_regenerate_chunk ───────────────────
  server.registerTool(
    "sixtydb_dubbing_regenerate_chunk",
    {
      title: "Regenerate one dubbed line",
      description: `Re-synthesize ONE line of a completed dub (optionally with new \`text\`) and splice it into the existing output. **This spends credits**, so nothing starts unless \`confirm: true\`.

**Params:** \`id\`, \`seg_index\` (zero-based, from sixtydb_dubbing_list_chunks), \`text\` (optional replacement), \`confirm\`.

**Returns:** 202 with the regeneration entry. It runs async: poll sixtydb_dubbing_list_chunk_regenerations.

${AUTH_NOTE}`,
      inputSchema: DubbingRegenerateChunkSchema,
      annotations: { title: "Regenerate dubbed line", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: DubbingRegenerateChunkParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Regenerating line ${params.seg_index} of dubbing job \`${params.id}\``, [
          "re-synthesize that line (with your new text if given) and rebuild the output",
          "charge credits to your workspace",
        ]);
      }
      try {
        const body = params.text ? { text: params.text } : {};
        const res = await api().post<any>(`/dubbing/${encodeURIComponent(params.id)}/chunks/${params.seg_index}/regenerate`, body, { "x-60db-client": "mcp" });
        const r = res.regeneration || res.data || res;
        return respond(
          `**Regeneration started** for line ${params.seg_index}\n${scalarRows(r)}\n\nPoll sixtydb_dubbing_list_chunk_regenerations (\`id: ${params.id}\`) until it finishes.` + jsonBlock("Details", r),
          res, params.response_format
        );
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_update_segments ────────────────────
  server.registerTool(
    "sixtydb_dubbing_update_segments",
    {
      title: "Edit dubbing segments and re-render",
      description: `Save edited translated segments and **re-render the whole dub** (skips transcription and translation, re-synthesizes exactly these lines over the original). **This spends credits**, so nothing happens unless \`confirm: true\`. Only for jobs that are completed or failed (else 409).

**Params:** \`id\`, \`segments\` (the FULL list; each needs non-empty \`text\`, plus \`start\`, \`end\`, optional \`id\`, \`source_text\`, \`speaker\`, \`speed\`, \`delivery\`), \`voice_id\` (switch voice), \`options\`, \`confirm\`. Get the current segments from sixtydb_dubbing_get first.

**Returns:** the job, now pending again. Poll sixtydb_dubbing_get until completed.

${AUTH_NOTE}`,
      inputSchema: DubbingUpdateSegmentsSchema,
      annotations: { title: "Update dubbing segments", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: DubbingUpdateSegmentsParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Saving ${params.segments.length} segment(s) and re-rendering dubbing job \`${params.id}\``, [
          "replace the job's translated segments with the ones you gave",
          "discard the current output and re-synthesize the whole dub",
          "charge credits to your workspace",
        ]);
      }
      try {
        const { id, confirm: _confirm, response_format, ...body } = params;
        const res = await api().put<any>(`/dubbing/${encodeURIComponent(id)}/segments`, body);
        const j = res.job || res.data?.job || res.data || res;
        return respond(
          `**Re-rendering with your edits**\n${scalarRows(j)}\n\nPoll sixtydb_dubbing_get (\`id: ${id}\`) until it is completed.` + jsonBlock("Details", j),
          res, response_format
        );
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_retry ──────────────────────────────
  server.registerTool(
    "sixtydb_dubbing_retry",
    {
      title: "Retry a failed dubbing job",
      description: `Re-queue a FAILED job unchanged (same source, languages and options), e.g. after a transient upstream outage. It may spend credits again, so nothing happens unless \`confirm: true\`. Only failed jobs can be retried (else 409).

**Returns:** the job, pending again. Poll sixtydb_dubbing_get.

${AUTH_NOTE}`,
      inputSchema: DubbingRetrySchema,
      annotations: { title: "Retry dubbing job", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: DubbingRetryParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Retrying failed dubbing job \`${params.id}\``, [
          "re-run the job from the start with the same source and settings",
          "possibly charge credits again",
        ]);
      }
      try {
        const res = await api().post<any>(`/dubbing/${encodeURIComponent(params.id)}/retry`, {}, { "x-60db-client": "mcp" });
        const j = res.job || res.data?.job || res.data || res;
        return respond(
          `**Retrying dub**\n${scalarRows(j)}\n\nPoll sixtydb_dubbing_get (\`id: ${params.id}\`) until it is completed.` + jsonBlock("Details", j),
          res, params.response_format
        );
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );

  // ── sixtydb_dubbing_delete ─────────────────────────────
  server.registerTool(
    "sixtydb_dubbing_delete",
    {
      title: "Delete a dubbing job",
      description: `Permanently delete a dubbing job and its stored source and dubbed files. Allowed at any status (a running job just stops). **Cannot be undone**, so nothing is deleted unless \`confirm: true\`.

${AUTH_NOTE}`,
      inputSchema: DubbingDeleteSchema,
      annotations: { title: "Delete dubbing job", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (params: DubbingDeleteParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Deleting dubbing job \`${params.id}\``, [
          "permanently remove the job and its source and dubbed files",
          "not refund any credits already charged",
        ]);
      }
      try {
        const res = await api().delete<any>(`/dubbing/${encodeURIComponent(params.id)}`);
        return respond(`**Deleted** dubbing job \`${params.id}\`.`, res, params.response_format);
      } catch (error) {
        return handleDubbingError(error);
      }
    }
  );
}
