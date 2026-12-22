/**
 * What a worker run's own events say about how it ended: a `claude -p` run's
 * stream-json lines and a background run's transcript lines, folded into one
 * `RunEnd` (`foldRunEvent`), with the usage limit it ended on (`endedOnLimit`),
 * why it could not do its work (`failureReason`) and its `WORKER-RESULT:` line
 * (`workerVerdict`). Pure: no process, no pod.
 */

import { reportableModel } from "../lib/conversation-headers.js";

/**
 * The `error` values Claude Code puts on an API-error assistant message that
 * mean the ACCOUNT is out (SDKAssistantMessage.error; transcript `error`).
 * Verified on Claude Code 2.1.309 (and present in 2.1.296): a usage limit is
 * `error: "rate_limit"`, `apiError: "usage_limit_reached"`, status 429, with
 * `apiErrorParams.rate_limit_info.resetsAt` (epoch seconds) — 507 such
 * entries in this Mac's transcripts, text "You've hit your session limit ·
 * resets 7:30am". `billing_error` = out of credits.
 */
const LIMIT_ERRORS = new Set(["rate_limit", "billing_error"]);

export interface LimitHit {
  error: string;
  /** When the limit lifts (ms), when Claude Code said. */
  resetsAt?: number;
}

/** What one run's events say about how it ended. */
export interface RunEnd {
  claudeSessionId?: string;
  /** The model the stream's `init` names, when it is an id the pod keeps. */
  model?: string;
  /** The `result` text (stream) or the last main assistant text (transcript). */
  text?: string;
  /** Set when the run's LAST main-thread turn was refused by a usage limit. */
  limit?: LimitHit;
  isError?: boolean;
  /**
   * The Claude API error category the run last hit and no healthy turn got past
   * (`system/api_retry`'s `error`, or an API-error assistant message's): authentication_failed,
   * billing_error, rate_limit, overloaded… Read only to say why a run failed (`failureReason`).
   */
  apiError?: string;
  /** The `result` said the login failed (Claude Code prints that failure as the result). */
  authFailed?: boolean;
  /** MCP servers that did not start: `system/init`'s `mcp_server_errors`, and `mcp_servers` with status `failed`. */
  mcpFailed?: string[];
  /** Plugins that did not load: `system/init`'s `plugin_errors`. */
  pluginFailed?: string[];
}

/** The names in an init array (`mcp_server_errors[].name`, `plugin_errors[].plugin`), at most 5. */
function initNames(list: unknown, key: "name" | "plugin", keep: (o: Record<string, unknown>) => boolean = () => true): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((o): o is Record<string, unknown> => !!o && typeof o === "object" && keep(o as Record<string, unknown>))
    .map((o) => o[key])
    .filter((n): n is string => typeof n === "string" && n.length > 0)
    .slice(0, 5);
}

/**
 * A `result` text that says the run could not sign in (Claude Code prints a login
 * failure as the run's result on stdout): "Not logged in · Please run /login",
 * "Invalid API key · Please run /login", "Failed to authenticate: OAuth session expired".
 */
const AUTH_FAILURE_TEXT = /not logged in|please run \/login|invalid api key|failed to authenticate|oauth (?:session|token) (?:has )?expired/i;

/**
 * Why a run could not do its work, in plain words, from its own events; undefined
 * when they say nothing. A usage limit is not here: it has its own path (`endedOnLimit`).
 */
export function failureReason(end: RunEnd): string | undefined {
  const why: string[] = [];
  if (end.authFailed || end.apiError === "authentication_failed") {
    why.push("needs a login on this computer: run `claude` once and sign in");
  } else if (end.apiError) {
    why.push(API_ERROR_WORDS[end.apiError] ?? `the Claude API failed (${end.apiError})`);
  }
  if (end.mcpFailed?.length) {
    why.push(`${end.mcpFailed.length === 1 ? "an MCP server" : "MCP servers"} failed to start: ${end.mcpFailed.join(", ")}`);
  }
  if (end.pluginFailed?.length) {
    why.push(`${end.pluginFailed.length === 1 ? "a plugin" : "plugins"} failed to load: ${end.pluginFailed.join(", ")}`);
  }
  return why.length ? why.join("; ") : undefined;
}

/** `system/api_retry`'s error categories (Claude Code's headless docs), as the room reads them. */
const API_ERROR_WORDS: Record<string, string> = {
  oauth_org_not_allowed: "this computer's Claude login belongs to an organization that may not use it: sign in with another account",
  account_on_hold: "the Claude account is on hold",
  billing_error: "the Claude account has a billing problem (out of credits)",
  rate_limit: "rate limited by the Claude API",
  overloaded: "the Claude API was overloaded",
  model_not_found: "the model was not found",
  server_error: "the Claude API failed (server error)",
  cloud_credential_error: "the cloud provider's credentials were refused",
};

function epochToMs(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v * 1000 : undefined;
}

/**
 * Fold one event (a stream-json line of `claude -p`, or a transcript line of
 * a background session — the two spell the fields differently) into the run's
 * ending. A later healthy assistant message clears an earlier limit: only a
 * run whose last turn hit the limit "ended on a limit".
 */
export function foldRunEvent(end: RunEnd, ev: Record<string, unknown>, rejectedResetsAt?: { at?: number }): RunEnd {
  const type = ev.type;
  if (type === "system" && ev.subtype === "init") {
    const mcpFailed = [
      ...new Set([
        ...initNames(ev.mcp_server_errors, "name"),
        ...initNames(ev.mcp_servers, "name", (o) => o.status === "failed"),
      ]),
    ];
    const pluginFailed = initNames(ev.plugin_errors, "plugin");
    const next: RunEnd = {
      ...end,
      ...(mcpFailed.length ? { mcpFailed } : {}),
      ...(pluginFailed.length ? { pluginFailed } : {}),
    };
    if (typeof ev.session_id !== "string" || end.claudeSessionId) return next;
    const model = typeof ev.model === "string" ? reportableModel(ev.model) : undefined;
    return { ...next, claudeSessionId: ev.session_id, ...(model ? { model } : {}) };
  }
  if (type === "system" && ev.subtype === "api_retry") {
    return typeof ev.error === "string" && ev.error ? { ...end, apiError: ev.error } : end;
  }
  if (type === "rate_limit_event") {
    const info = ev.rate_limit_info as { status?: string; resetsAt?: number } | undefined;
    if (info?.status === "rejected" && rejectedResetsAt) rejectedResetsAt.at = epochToMs(info.resetsAt);
    return end;
  }
  if (type === "assistant") {
    // Subagent turns (parent_tool_use_id / isSidechain) never decide how the run ended.
    if (ev.parent_tool_use_id || ev.isSidechain) return end;
    const error = typeof ev.error === "string" ? ev.error : undefined;
    if (error && LIMIT_ERRORS.has(error)) {
      const params = (ev.api_error_params ?? ev.apiErrorParams) as { rate_limit_info?: { resetsAt?: number } } | undefined;
      return { ...end, limit: { error, resetsAt: epochToMs(params?.rate_limit_info?.resetsAt) ?? rejectedResetsAt?.at } };
    }
    if (error || ev.isApiErrorMessage) return error ? { ...end, apiError: error } : end;
    const content = (ev.message as { content?: unknown } | undefined)?.content;
    const text = Array.isArray(content)
      ? content
          .filter((b): b is { type: string; text: string } => !!b && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
          .map((b) => b.text)
          .join("\n")
      : undefined;
    return { ...end, limit: undefined, apiError: undefined, ...(text ? { text } : {}) };
  }
  if (type === "result") {
    const next: RunEnd = { ...end, isError: ev.is_error === true };
    if (typeof ev.result === "string") next.text = ev.result;
    if (next.isError && typeof ev.result === "string" && AUTH_FAILURE_TEXT.test(ev.result)) next.authFailed = true;
    if (ev.api_error_status === 429 && !next.limit) next.limit = { error: "rate_limit", resetsAt: rejectedResetsAt?.at };
    return next;
  }
  return end;
}

/** A run that printed its WORKER-RESULT verdict finished its protocol: never a limit. */
export function endedOnLimit(end: RunEnd): LimitHit | undefined {
  if (workerVerdict(end.text)) return undefined;
  return end.limit;
}

/** The final `WORKER-RESULT:` line of a run's result text, if present. */
export function workerVerdict(resultText: string | undefined): string | undefined {
  if (!resultText) return undefined;
  const lines = resultText.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /WORKER-RESULT:\s*(.+)$/.exec(lines[i]);
    if (m) return m[1].trim();
  }
  return undefined;
}
