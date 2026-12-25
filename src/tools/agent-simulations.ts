/**
 * Agent Simulation Tools
 *
 * Test and evaluate a voice agent before (and after) it takes real calls:
 *   - Simulations: list, get, estimate (free dry run), start, pause/resume/cancel, re-run
 *   - Fixes: suggest a script fix from a run, apply it, undo it
 *   - Evals and metrics: list evals, metrics for one version, compare two versions
 *
 * Backend routes (base /agents):
 *   GET  /:agentId/simulations            POST /:agentId/simulations
 *   POST /:agentId/simulations/estimate   GET  /:agentId/evals
 *   GET  /simulations/:runId              POST /simulations/:runId/{pause|resume|cancel}
 *   POST /simulations/:runId/rerun        POST /simulations/:runId/fix
 *   POST /simulations/:runId/fix/apply    POST /simulations/:runId/fix/undo
 *   GET  /:agentId/metrics                GET  /:agentId/metrics/compare
 *
 * Safety rules enforced here:
 *   - Starting or re-running a simulation spends AI credits, and a fix
 *     suggestion is one paid model request, so each needs confirm:true.
 *   - The estimate is a free dry run: nothing is queued or charged.
 *   - Applying/undoing a fix writes the agent's script; the backend rejects a
 *     stale base_hash with 409 so a newer edit is never overwritten.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  AgentsListSimulationsSchema,
  AgentsSimulationRunSchema,
  AgentsEstimateSimulationSchema,
  AgentsStartSimulationSchema,
  AgentsControlSimulationSchema,
  AgentsRerunSimulationSchema,
  AgentsSuggestFixSchema,
  AgentsSaveFixSchema,
  AgentsListEvalsSchema,
  AgentsGetMetricsSchema,
  AgentsCompareMetricsSchema,
  AgentsListSimulationsParams,
  AgentsSimulationRunParams,
  AgentsEstimateSimulationParams,
  AgentsStartSimulationParams,
  AgentsControlSimulationParams,
  AgentsRerunSimulationParams,
  AgentsSuggestFixParams,
  AgentsSaveFixParams,
  AgentsListEvalsParams,
  AgentsGetMetricsParams,
  AgentsCompareMetricsParams,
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
  POLICY_DENY: "The workspace's plan or your role does not allow this. Reads need a Pro or Business plan, runs need an active plan. Upgrade in the 60db app (Billing) or ask a workspace admin for a role that can run simulations.",
  SIMULATION_TOO_LARGE: "A request may queue at most 1000 calls (count x repeats). Lower count or repeats.",
  INSUFFICIENT_CREDITS: "Not enough AI credits. Top up or upgrade in the 60db app (Billing).",
  RATE_LIMITED: "Too many requests right now. Wait a moment and try again.",
  AGENT_NOT_FOUND: "Agent not found. Use sixtydb_agents_list to see valid agent IDs.",
  AGENTS_DISABLED: "Agents are not enabled on this API.",
  AGENTS_BETA_ONLY: "Agents are not enabled for this workspace yet. Contact 60db support.",
};

const CODE_SUFFIX = /\(code: ([A-Z_]+)\)\s*$/;

/**
 * Map backend `code` (ApiError.details.code, or the "(code: X)" suffix the
 * api-client appends to the message) to actionable text.
 */
function handleSimulationError(error: unknown, conflictHint?: string): ReturnType<typeof errorResult> {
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
    if (conflictHint && err.statusCode === 409) {
      return errorResult(`**Conflict** (409): ${message}\n\n${conflictHint}`);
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

function runSummary(r: any): string {
  return `- \`${r.id ?? r.run_id}\` ${r.status ?? ""}` +
    (r.mode ? ` (${r.mode})` : "") +
    (r.created_at ? `, ${r.created_at}` : "");
}

function confirmNeeded(what: string, consequences: string[]) {
  return errorResult(
    `**Confirmation required - nothing was started.**\n\n${what} will:\n` +
    consequences.map((c) => `- ${c}`).join("\n") +
    `\n\nCall this tool again with \`confirm: true\` to proceed.`
  );
}

const PLAN_NOTE = `Plan-gated: reads need a Pro or Business plan and runs need an active plan. A 403 (code POLICY_DENY) means the plan or your role does not allow it. A 429 is the per-user rate limit: wait and retry. Auth: \`Authorization: Bearer <API key or JWT>\`.`;

// ─ Tool registration ──────────────────────────────────────

export function registerAgentSimulationsTools(server: McpServer): void {
  const api = () => getApiClient();

  // ── sixtydb_agents_list_simulations ────────────────────
  server.registerTool(
    "sixtydb_agents_list_simulations",
    {
      title: "List agent simulations",
      description: `List an agent's simulation runs (paged), newest first.

${PLAN_NOTE}`,
      inputSchema: AgentsListSimulationsSchema,
      annotations: { title: "List simulations", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsListSimulationsParams) => {
      try {
        const res = await api().get<any>(`/agents/${params.agent_id}/simulations`, { limit: params.limit, offset: params.offset });
        const d = res.data || res;
        const runs: any[] = Array.isArray(d) ? d : d.runs || d.simulations || d.items || [];
        const md = `**Simulations** (${runs.length}${d.total != null ? ` of ${d.total}` : ""})\n\n` +
          (runs.length ? runs.map(runSummary).join("\n") : "_No simulations yet. Start one with sixtydb_agents_start_simulation._");
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_get_simulation ──────────────────────
  server.registerTool(
    "sixtydb_agents_get_simulation",
    {
      title: "Get a simulation run",
      description: `Get one simulation run: status, progress, per-scenario results and checks.

**While a run is going, poll every 3-5 seconds** until its status is finished (completed, failed or cancelled).

${PLAN_NOTE}`,
      inputSchema: AgentsSimulationRunSchema,
      annotations: { title: "Get simulation", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsSimulationRunParams) => {
      try {
        const res = await api().get<any>(`/agents/simulations/${params.run_id}`);
        const d = res.data || res;
        const md = `### Simulation \`${params.run_id}\`\n${scalarRows(d)}` + jsonBlock("Details", Object.fromEntries(Object.entries(d).filter(([, v]) => v != null && typeof v === "object")));
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_estimate_simulation ─────────────────
  server.registerTool(
    "sixtydb_agents_estimate_simulation",
    {
      title: "Estimate a simulation (free dry run)",
      description: `Estimate how many calls and credits a simulation would use. **Free: nothing is queued or charged.** Run this before sixtydb_agents_start_simulation.

**Params:** \`scenarios\` (1-50, default 12), \`repeats\` (1-100, default 1), \`priority\` (manual or ci; ci is API-key only), optional \`max_calls\`, \`max_credits\` (needs \`estimated_credits_per_call\`).

${PLAN_NOTE}`,
      inputSchema: AgentsEstimateSimulationSchema,
      annotations: { title: "Estimate simulation", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsEstimateSimulationParams) => {
      try {
        if (params.max_credits !== undefined && params.estimated_credits_per_call === undefined) {
          return errorResult("**Validation error** on `estimated_credits_per_call`: required when `max_credits` is given.");
        }
        const { agent_id, response_format, ...body } = params;
        const res = await api().post<any>(`/agents/${agent_id}/simulations/estimate`, body);
        const d = res.data || res;
        return respond(`**Simulation estimate** (nothing charged)\n${scalarRows(d)}` + jsonBlock("Details", d), res, response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_start_simulation ────────────────────
  server.registerTool(
    "sixtydb_agents_start_simulation",
    {
      title: "Start an agent simulation",
      description: `Run simulated calls against an agent to test it. **This spends AI credits.** Estimate first with sixtydb_agents_estimate_simulation.

**Modes:** \`generate\` makes \`count\` scenarios (9-50, default 12; optional \`sample_rate\` 8000/16000/24000). \`custom\` runs your \`scenario\` object ({steps, checks}, required). \`count\`/\`sample_rate\` are generate-only, \`scenario\` is custom-only.
**Limits:** \`repeats\` (1-100); one request queues at most 1000 calls (count x repeats). Optional \`max_concurrency\` (1-20), \`max_calls\`, \`max_minutes\`, \`max_credits\` + \`estimated_credits_per_call\` (if omitted the server assumes 500 credits per call and caps the run at that x calls), \`baseline_run_id\`.
- \`confirm\` (boolean, default false): **Without \`confirm: true\` this tool starts nothing and only explains the cost.**

**Returns:** the queued run. Poll with sixtydb_agents_get_simulation every 3-5 s; pause/resume/cancel with sixtydb_agents_control_simulation.

${PLAN_NOTE}`,
      inputSchema: AgentsStartSimulationSchema,
      annotations: { title: "Start simulation", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsStartSimulationParams) => {
      if (params.mode === "custom" && !params.scenario) {
        return errorResult("**Validation error** on `scenario`: required when `mode` is `custom`.");
      }
      if (params.mode === "generate" && params.scenario) {
        return errorResult("**Validation error** on `scenario`: only allowed when `mode` is `custom`.");
      }
      if (params.mode === "custom" && (params.sample_rate !== undefined)) {
        return errorResult("**Validation error** on `sample_rate`: only allowed when `mode` is `generate`.");
      }
      const calls = (params.mode === "generate" ? params.count : 1) * params.repeats;
      if (params.confirm !== true) {
        return confirmNeeded(`Starting a ${params.mode} simulation for agent \`${params.agent_id}\` (${calls} simulated call${calls === 1 ? "" : "s"})`, [
          "bill AI credits for every simulated call (speech and model runtime)",
          params.max_credits ? `stop at the ceiling of ${params.max_credits} credits` : "use the default ceiling of 500 credits per call unless you set max_credits",
          "run until finished unless you pause or cancel it",
        ]);
      }
      try {
        const { agent_id, confirm: _confirm, response_format, ...rest } = params;
        const body: Record<string, unknown> = { ...rest };
        if (params.mode === "custom") delete body.count;
        const res = await api().post<any>(`/agents/${agent_id}/simulations`, body, { "x-60db-client": "mcp" });
        const d = res.data || res;
        return respond(`**Simulation started**\n${scalarRows(d)}\n\nTrack it with sixtydb_agents_get_simulation (\`run_id: ${d.id ?? d.run_id}\`), polling every 3-5 s.` + jsonBlock("Details", d), res, response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_control_simulation ──────────────────
  server.registerTool(
    "sixtydb_agents_control_simulation",
    {
      title: "Pause, resume or cancel a simulation",
      description: `Control a running simulation: \`action\` is pause, resume or cancel. Resume needs an active plan. Cancel stops further calls (already-run calls stay billed).

${PLAN_NOTE}`,
      inputSchema: AgentsControlSimulationSchema,
      annotations: { title: "Control simulation", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsControlSimulationParams) => {
      try {
        const res = await api().post<any>(`/agents/simulations/${params.run_id}/${params.action}`, {}, { "x-60db-client": "mcp" });
        const d = res.data || res;
        return respond(`**Simulation ${params.action} requested**: \`${params.run_id}\`\n${scalarRows(d)}`, res, params.response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_rerun_simulation ────────────────────
  server.registerTool(
    "sixtydb_agents_rerun_simulation",
    {
      title: "Re-run a simulation",
      description: `Replay a finished run's scenarios against a draft (\`draft_id\`) or against the agent as it is now (\`agent: "current"\`). Pass exactly one of the two. **This spends AI credits.**

Optional: \`repeats\` (1-10), \`priority\`, \`max_concurrency\`, \`max_calls\`, \`max_minutes\`, \`max_credits\`, \`estimated_credits_per_call\`, \`baseline_run_id\`.
- \`confirm\` (boolean, default false): **Without \`confirm: true\` this tool starts nothing and only explains the cost.**

${PLAN_NOTE}`,
      inputSchema: AgentsRerunSimulationSchema,
      annotations: { title: "Re-run simulation", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsRerunSimulationParams) => {
      if (params.agent && params.draft_id !== undefined) {
        return errorResult("**Validation error** on `draft_id`: not allowed when `agent` is set.");
      }
      if (!params.agent && params.draft_id === undefined) {
        return errorResult("**Validation error** on `draft_id`: required when `agent` is not set (or pass `agent: \"current\"`).");
      }
      if (params.confirm !== true) {
        return confirmNeeded(`Re-running simulation \`${params.run_id}\` against ${params.agent ? "the agent as it is now" : `draft \`${params.draft_id}\``}`, [
          "bill AI credits for every simulated call",
          "run until finished unless you pause or cancel it",
        ]);
      }
      try {
        const { run_id, confirm: _confirm, response_format, ...body } = params;
        const res = await api().post<any>(`/agents/simulations/${run_id}/rerun`, body, { "x-60db-client": "mcp" });
        const d = res.data || res;
        return respond(`**Re-run started**\n${scalarRows(d)}\n\nTrack it with sixtydb_agents_get_simulation (\`run_id: ${d.id ?? d.run_id}\`).` + jsonBlock("Details", d), res, response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_suggest_fix ─────────────────────────
  server.registerTool(
    "sixtydb_agents_suggest_fix",
    {
      title: "Suggest a script fix from a simulation",
      description: `Ask the model to propose a script fix for the problems a run found. **This is one paid model request.** Nothing is saved.
- \`confirm\` (boolean, default false): **Without \`confirm: true\` this tool does nothing and only explains the cost.**

**Returns:** \`{base_hash, before, after, changes, problems}\`. Review the change, then save it with sixtydb_agents_apply_fix using \`base_hash\` and the \`after\` script (or an edited one).

${PLAN_NOTE}`,
      inputSchema: AgentsSuggestFixSchema,
      annotations: { title: "Suggest fix", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsSuggestFixParams) => {
      if (params.confirm !== true) {
        return confirmNeeded(`Generating a fix for simulation \`${params.run_id}\``, [
          "make one paid model request",
          "return a proposed script and a base_hash; the agent is NOT changed until you call sixtydb_agents_apply_fix",
        ]);
      }
      try {
        const res = await api().post<any>(`/agents/simulations/${params.run_id}/fix`, {}, { "x-60db-client": "mcp" });
        const d = res.data || res;
        const md = `**Fix suggested** (nothing saved)\n\n- **base_hash**: \`${d.base_hash}\`\n` +
          jsonBlock("Changes", d.changes) + jsonBlock("Problems", d.problems) +
          (d.after ? `\n\n**Proposed script**:\n${d.after}` : "") +
          `\n\nApply with sixtydb_agents_apply_fix (\`base_hash\` + the script above).`;
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  const conflict = "The agent's script changed since the fix was previewed. Run sixtydb_agents_suggest_fix again to get a fresh base_hash.";

  // ── sixtydb_agents_apply_fix ───────────────────────────
  server.registerTool(
    "sixtydb_agents_apply_fix",
    {
      title: "Apply a suggested script fix",
      description: `Save a fix from sixtydb_agents_suggest_fix to the agent. **This changes the agent's script.** Pass the \`base_hash\` (64 hex) from the suggestion and the \`script\` to save (1-64000 chars). Undo with sixtydb_agents_undo_fix.

A 409 means the agent changed since the preview: run sixtydb_agents_suggest_fix again.

Needs agent write permission. ${PLAN_NOTE}`,
      inputSchema: AgentsSaveFixSchema,
      annotations: { title: "Apply fix", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsSaveFixParams) => {
      try {
        const { run_id, response_format, ...body } = params;
        const res = await api().post<any>(`/agents/simulations/${run_id}/fix/apply`, body, { "x-60db-client": "mcp" });
        return respond(`**Fix applied** to the agent from run \`${run_id}\`.\n${scalarRows(res.data || res)}\n\nUndo with sixtydb_agents_undo_fix.`, res, response_format);
      } catch (error) {
        return handleSimulationError(error, conflict);
      }
    }
  );

  // ── sixtydb_agents_undo_fix ────────────────────────────
  server.registerTool(
    "sixtydb_agents_undo_fix",
    {
      title: "Undo an applied script fix",
      description: `Put the agent's previous script back after sixtydb_agents_apply_fix. **This changes the agent's script.** Pass the same \`base_hash\` and the \`script\` to restore (the \`before\` text from the suggestion). A 409 means the agent changed since: re-run sixtydb_agents_suggest_fix.

Needs agent write permission. ${PLAN_NOTE}`,
      inputSchema: AgentsSaveFixSchema,
      annotations: { title: "Undo fix", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params: AgentsSaveFixParams) => {
      try {
        const { run_id, response_format, ...body } = params;
        const res = await api().post<any>(`/agents/simulations/${run_id}/fix/undo`, body, { "x-60db-client": "mcp" });
        return respond(`**Fix undone** for run \`${run_id}\`.\n${scalarRows(res.data || res)}`, res, response_format);
      } catch (error) {
        return handleSimulationError(error, conflict);
      }
    }
  );

  // ── sixtydb_agents_list_evals ──────────────────────────
  server.registerTool(
    "sixtydb_agents_list_evals",
    {
      title: "List an agent's evals",
      description: `List the evals (named checks) available for an agent.

${PLAN_NOTE}`,
      inputSchema: AgentsListEvalsSchema,
      annotations: { title: "List evals", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsListEvalsParams) => {
      try {
        const res = await api().get<any>(`/agents/${params.agent_id}/evals`);
        const d = res.data || res;
        const evals: any[] = Array.isArray(d) ? d : d.evals || d.items || [];
        const md = `**Evals** (${evals.length})\n\n` +
          (evals.length ? evals.map((e) => `- **${e.name ?? e.id}**${e.description ? `: ${e.description}` : ""}`).join("\n") : "_No evals._");
        return respond(md, res, params.response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_get_metrics ─────────────────────────
  server.registerTool(
    "sixtydb_agents_get_metrics",
    {
      title: "Get agent metrics",
      description: `Quality metrics for one agent version. \`source\`: production (real calls), simulation or test. \`agent_version\` (>=1). Optional time window \`from\`/\`to\` (unix seconds).

${PLAN_NOTE}`,
      inputSchema: AgentsGetMetricsSchema,
      annotations: { title: "Get metrics", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsGetMetricsParams) => {
      try {
        const { agent_id, response_format, ...query } = params;
        const res = await api().get<any>(`/agents/${agent_id}/metrics`, query);
        const d = res.data || res;
        return respond(`**Metrics** for \`${agent_id}\` v${params.agent_version} (${params.source})\n${scalarRows(d)}` + jsonBlock("Details", d), res, response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );

  // ── sixtydb_agents_compare_metrics ─────────────────────
  server.registerTool(
    "sixtydb_agents_compare_metrics",
    {
      title: "Compare two agent versions",
      description: `Compare metrics between two versions (\`version_a\` vs \`version_b\`) of an agent from one \`source\`. Statistical significance needs at least 30 samples per side. Optional \`from\`/\`to\` window (unix seconds).

${PLAN_NOTE}`,
      inputSchema: AgentsCompareMetricsSchema,
      annotations: { title: "Compare metrics", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params: AgentsCompareMetricsParams) => {
      try {
        const { agent_id, response_format, ...query } = params;
        const res = await api().get<any>(`/agents/${agent_id}/metrics/compare`, query);
        const d = res.data || res;
        return respond(`**Metrics comparison** v${params.version_a} vs v${params.version_b} (${params.source})\n${scalarRows(d)}` + jsonBlock("Details", d), res, response_format);
      } catch (error) {
        return handleSimulationError(error);
      }
    }
  );
}
