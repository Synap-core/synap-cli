/**
 * What a worker tells the pod about its runs: the headers of a run's own MCP
 * config, of the call that reports a run's end and of the worker's poll (ONE
 * builder, `workerRunHeaders`), and the verdict a run's end owes its session
 * (`pendingSettle`: what it said, or for a run that died without a verdict the
 * sentence that says how it ended). Pure: the worker makes the calls.
 */

import {
  CONVERSATION_HEADER,
  PROCESS_HEADER,
  RUNNER_STATE_HEADER,
  RUN_EXIT_HEADER,
  RUN_REASON_HEADER,
  RUN_VERDICT_HEADER,
  SESSION_HEADER,
  claudeCodeConversation,
  clientHeader,
  encodeRunReason,
  modelHeaders,
  runningHeader,
  workerRunnerHeader,
} from "../lib/conversation-headers.js";
import type { RunRecord } from "./worker-state.js";
import { maskSecrets } from "../lib/host/logs.js";
import { redactSecrets } from "../lib/host/tool.js";
import { safeText } from "../lib/term.js";

/**
 * The pod MCP server every run gets, under this name, carrying the WORKER
 * AGENT's own key. Runs never inherit the server in ~/.claude.json: whatever
 * key that file holds (a `synap login --reconnect` on the box rewrites it with
 * another agent's) would decide who the run posts as, and the worker would
 * then read its own posts as follow-ups (2026-10-20).
 */
export const RUN_MCP_SERVER = "synap-worker";

/**
 * The provider every CLAUDE run's model is served by: Anthropic, on the account's
 * subscription. By construction of the run's environment (`workerEnv`): no
 * `ANTHROPIC_*` (key, token, base URL) and no provider switch
 * (`RUN_ENV_BLOCKLIST`) reaches it. Reported as `X-Synap-Model-Provider`. A
 * program engine's run (Codex, Hermes...) names none: the worker does not know
 * which provider that program uses, and unknown is never "anthropic".
 */
export const WORKER_MODEL_PROVIDER = "anthropic";

/**
 * A program engine's run conversation, `<template>:<id>` (`codex:<uuid>`), never
 * `claude-code:`: its calls are not a Claude Code conversation. The template slug
 * is the harness when it is one the pod reads (`[a-z][a-z0-9-]{0,31}`), else
 * `program`. `undefined` for an id that is not a uuid.
 */
export function programConversation(template: string, id: string | undefined): string | undefined {
  const slug = template.trim().toLowerCase();
  const harness = /^[a-z][a-z0-9-]{0,31}$/.test(slug) && slug !== "claude-code" ? slug : "program";
  const v = id?.trim();
  return v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? `${harness}:${v.toLowerCase()}` : undefined;
}

/** What one set of worker headers says; every fact is optional, and an absent one sends nothing. */
export interface RunHeaderFacts {
  /** The run's Claude session id: names the conversation to the pod, one id across resumes. */
  claudeSessionId?: string;
  /**
   * A PROGRAM engine's run (its template slug, `codex`): its conversation is
   * `<template>:<id>` (`programConversation`) and it names no provider. Absent:
   * a Claude Code run (`claude-code:<id>`, Anthropic).
   */
  program?: string;
  /** The launch's process identity (`runProcessIdentity`), sent with `state`: the pod keeps one runner row per process. */
  process?: string;
  state?: "busy" | "ended";
  /** The focus session the run works (`X-Synap-Session`): the pod records the runner row on it. */
  sessionId?: string;
  /** On a run's own calls: the provider always (the subscription), the model once known. */
  model?: { id: string | undefined };
  /** How the run's process ended (`runExit`), on its end report. */
  exit?: string;
  verdict?: VerdictStatus;
  /** Why, with the verdict (its sentence), as `X-Synap-Run-Reason` (`encodeRunReason`); sent only with a verdict. */
  reason?: string;
  /** The processes of the runs still alive, on the poll (`X-Synap-Running`, their heartbeat). */
  running?: readonly string[];
}

/**
 * THE worker's run headers, for its three kinds of call: a run's own MCP config
 * (`runMcpConfig`, state `busy`), the call that reports a run's end
 * (`runEndHeaders`, state `ended`) and the worker's poll (only the runs still
 * alive). The worker's runner stamp rides on every one (the pod's `launched_by`;
 * `once` for a `--once` worker, which never stamps the key served).
 */
export function workerRunHeaders(f: RunHeaderFacts, mode?: "once"): Record<string, string> {
  const conversation = f.program ? programConversation(f.program, f.claudeSessionId) : claudeCodeConversation(f.claudeSessionId);
  const reason = f.verdict ? encodeRunReason(f.reason) : undefined;
  return {
    ...(conversation ? { [CONVERSATION_HEADER]: conversation } : {}),
    ...(f.process && f.state ? { [PROCESS_HEADER]: f.process, [RUNNER_STATE_HEADER]: f.state } : {}),
    ...(f.sessionId ? { [SESSION_HEADER]: f.sessionId } : {}),
    ...workerRunnerHeader(undefined, mode),
    ...(f.model ? modelHeaders(f.model.id, f.program ? undefined : WORKER_MODEL_PROVIDER) : {}),
    ...(f.exit ? { [RUN_EXIT_HEADER]: f.exit } : {}),
    ...(f.verdict ? { [RUN_VERDICT_HEADER]: f.verdict } : {}),
    ...(reason ? { [RUN_REASON_HEADER]: reason } : {}),
    ...runningHeader(f.running ?? []),
  };
}

/** THE pod MCP url a run reaches: its own config's (`runMcpConfig`) and a template's entry (`writeTemplateMcp`). */
export function runMcpUrl(podUrl: string): string {
  return `${podUrl.replace(/\/+$/, "")}/mcp`;
}

export function runMcpConfig(
  podUrl: string,
  apiKey: string,
  /** The run's Claude session id: names the conversation to the pod, one id across resumes. */
  claudeSessionId?: string,
  /** The launch's process identity (`runProcessIdentity`): the pod keeps one runner row per process. */
  processIdentity?: string,
  /** The model the run is known to use (a resume: what its first launch said), when known. */
  model?: string,
  /**
   * The focus session the run works (`X-Synap-Session`: the pod records the runner row on it),
   * and how its worker runs (`once` for a `--once` worker), sent with the worker's runner stamp.
   */
  run: { sessionId?: string; mode?: "once"; program?: string } = {}
): { mcpServers: Record<string, unknown> } {
  const conversation = run.program ? programConversation(run.program, claudeSessionId) : claudeCodeConversation(claudeSessionId);
  return {
    mcpServers: {
      [RUN_MCP_SERVER]: {
        type: "http",
        url: runMcpUrl(podUrl),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...clientHeader("synap-worker"),
          // A headless run calls the pod only inside its turn, so while it calls it is busy (a
          // wait for the person's answer included, as the bridge reports an interactive turn).
          // Its end is reported by the worker when the process exits (`runEndHeaders`). Its
          // process is named only with its conversation.
          ...workerRunHeaders(
            {
              claudeSessionId,
              program: run.program,
              process: conversation ? processIdentity : undefined,
              state: "busy",
              sessionId: run.sessionId,
              model: { id: model },
            },
            run.mode
          ),
        },
      },
    },
  };
}

/**
 * The headers of the worker's calls once a run's process exited: the run's
 * process (the worker's own `runProcessIdentity`), state `ended`, so the pod ends
 * that runner at once rather than when its live window runs out, with how it ended
 * when known: its exit (`X-Synap-Run-Exit`, `runExit`) and its verdict's status
 * (`X-Synap-Run-Verdict`). The run's focus session (`X-Synap-Session`) and the
 * worker's runner stamp ride along, as in the run's own config. Keyed on what the
 * worker always knows: a run that died before Claude Code named its conversation (a
 * login failure, a missing binary) is still reported, its conversation sent only
 * when known. None only for a record with no process (one from before processes).
 */
export function runEndHeaders(
  rec: Pick<RunRecord, "claudeSessionId" | "process" | "model"> & {
    sessionId?: string;
    exit?: string;
    verdict?: { status: VerdictStatus; sentence?: string };
    /** A program engine's run (its template slug): see `RunHeaderFacts.program`. */
    program?: string;
  },
  mode?: "once"
): Record<string, string> | undefined {
  if (!rec.process) return undefined;
  return workerRunHeaders(
    {
      claudeSessionId: rec.claudeSessionId,
      program: rec.program,
      process: rec.process,
      state: "ended",
      sessionId: rec.sessionId,
      model: { id: rec.model },
      exit: rec.exit,
      verdict: rec.verdict?.status,
      reason: rec.verdict?.sentence,
    },
    mode
  );
}

/** How a run's process ended, as the pod reads it: its exit code, or the name of the signal that stopped it. */
export function runExit(rec: Pick<RunRecord, "exitCode" | "exitSignal">): string | undefined {
  return typeof rec.exitCode === "number" ? String(rec.exitCode) : rec.exitSignal;
}

export type VerdictStatus = "done" | "blocked" | "failed";

/**
 * `done — <sentence>` (a `workerVerdict`) → its status and sentence; anything
 * else is no verdict. The separator may be a dash, a colon or a bar
 * (`blocked | <why>`, as Codex writes it, finding cfc61337). The prompt's own
 * template echoed back (`done | blocked | failed — …`, exactly those three in
 * that order) names no status: it is no verdict. `done | failed tests fixed`
 * is `done`, with its sentence.
 */
export function parseVerdict(verdict: string | undefined): { status: VerdictStatus; sentence: string } | undefined {
  // Markdown emphasis around the status (`**done** — …`) is not part of it.
  const text = (verdict?.trim() ?? "").replace(/^([*_]{1,2})(done|blocked|failed)\1/i, "$2");
  if (/^done\s*\|\s*blocked\s*\|\s*failed\b/i.test(text)) return undefined;
  const m = /^(done|blocked|failed)\b\s*(?:[—–:|-]+\s*)?(.*)$/i.exec(text);
  if (!m) return undefined;
  return { status: m[1].toLowerCase() as VerdictStatus, sentence: m[2].trim() };
}

/**
 * The verdict the session hears, given how the process ended: `done` only from
 * a run that exited cleanly; a run that said `done` and then exited non-zero is
 * `failed`, with what it said kept. `blocked` and `failed` stand as they are.
 */
export function verdictForExit(
  v: { status: VerdictStatus; sentence: string },
  exitedOk: boolean,
  exitCode?: number | null
): { status: VerdictStatus; sentence: string } {
  if (v.status !== "done" || exitedOk) return v;
  const how = typeof exitCode === "number" ? `the run exited ${exitCode}` : "the run did not end cleanly";
  return { status: "failed", sentence: `${how}${v.sentence ? `; it said done — ${v.sentence}` : ""}` };
}

/**
 * The sentence of a run whose result line names no verdict (`WORKER-RESULT:`
 * with no `done` / `blocked` / `failed`, or the prompt's template echoed back):
 * what it said, on one line, at most 300 characters.
 */
export function unreadVerdictSentence(line: string): string {
  const said = line.replace(/\s+/g, " ").trim();
  return cutLine(`its result line named no verdict: ${said}`, 300);
}

/**
 * `line` cut to at most `max` characters, `…` included, by whole code points:
 * a cut never splits a surrogate pair (an emoji), which would make the reason
 * a string no header can carry.
 */
export function cutLine(line: string, max: number): string {
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : line;
}

/** The last `max` code points of `text`: never half of a surrogate pair. */
export function lastChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(-max).join("") : text;
}

/**
 * The reason a launch the pod refused (a held refusal, only the person lifts it) is reported with:
 * `<CODE>: <message>` on one line, at most 300 characters (`X-Synap-Run-Reason`). The pod reads the code before the colon.
 */
export function heldReason(code: string, message: string): string {
  return cutLine(`${code}: ${message.replace(/\s+/g, " ").trim()}`, 300);
}

/** The one room line a verdict becomes. */
export function verdictRoomLine(v: { status: VerdictStatus; sentence: string }): string {
  return `Result: ${v.status}${v.sentence ? ` — ${v.sentence}` : ""}`;
}

/**
 * What the room hears from a run that FAILED without a verdict (it crashed,
 * exited non-zero without `WORKER-RESULT:`, sat blocked, vanished, ran out of
 * usage-limit resumes, or the worker restarted under it): how it ended and the
 * reason the record keeps, on one line.
 */
export function deadRunSentence(rec: Pick<RunRecord, "result" | "exitCode" | "exitSignal">): string {
  const how =
    typeof rec.exitCode === "number"
      ? `the run exited ${rec.exitCode} without a verdict`
      : rec.exitSignal
        ? `the run was stopped by ${rec.exitSignal} without a verdict`
        : "the run ended without a verdict";
  const why = (rec.result ?? "").replace(/\s+/g, " ").trim();
  return cutLine(why ? `${how}: ${why}` : how, 300);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * A program run's output as it may reach the room or the record: terminal
 * escape sequences removed, the run's OWN secrets (its GitHub token, broker
 * pass, account token) masked exactly, then anything shaped like a credential
 * (`redactSecrets`). Line breaks are kept: a verdict line is read from it.
 */
export function scrubRunOutput(text: string, secrets: readonly string[]): string {
  return redactSecrets(maskSecrets(text.replace(ANSI, ""), secrets));
}

/** The last `max` characters of scrubbed output, on one line with no control characters. */
export function outputTail(text: string, max: number): string {
  return lastChars(safeText(text).replace(/\s+/g, " ").trim(), max);
}

/**
 * A run's result with the worktrees it KEPT (unpushed work) named FIRST, so
 * the 300-character room line (`deadRunSentence`) cuts the output, never them.
 */
export function withKeptTrees(result: string | undefined, kept: readonly string[] | undefined): string | undefined {
  if (!kept?.length) return result;
  return `KEPT (unpushed work): ${kept.join("; ")}${result ? ` · ${result}` : ""}`;
}

/**
 * The verdict line of a run that exited cleanly without a `WORKER-RESULT:`
 * line (a Claude run or a program run): what it printed, as `blocked` for a
 * person to judge, never a `done` that would claim a deliverable on prose.
 */
export function noVerdictLine(program: string, printed: string | undefined, why?: string): string {
  const tail = lastChars((printed ?? "").replace(/\s+/g, " ").trim(), 200);
  return `blocked — ${program} ended without a WORKER-RESULT line${why ? ` (${why})` : ""}; ${tail ? `it printed: ${tail}` : "it printed nothing"}`;
}

/**
 * A run's end the pod has not heard yet, saved before the first try so that a
 * crash or an MCP blip between the local save and the pod write loses nothing:
 * the next tick (of this worker, or of the next one after a restart) retries it.
 * It names its own launch, so a later resume of the same session never changes
 * which runner it ends or which Result post it is.
 */
export interface PendingSettle {
  /** The launch's process identity and conversation: what the pod's runner row is keyed by. */
  process?: string;
  claudeSessionId?: string;
  /** The verdict to record; absent: the pod only hears the runner ended. */
  verdict?: { status: VerdictStatus; sentence: string };
  /** How the launch's process ended (`runExit`), sent as `X-Synap-Run-Exit`. */
  exit?: string;
  /**
   * The launch's program engine (`RunRecord.program`), saved with the end: the end names the
   * conversation its busy row did, even when the worker restarted under another engine.
   */
  program?: string;
  /** The Result post's `idempotencyKey`: a retry returns the post that already landed. */
  key: string;
  attempts: number;
}

/**
 * The end a run owes the pod, given what it said and how its process ended:
 * its verdict (`verdictForExit`), or for a run that failed without one a
 * synthesised `failed` (`deadRunSentence`), so a dead run is never silent; a
 * result line that names no verdict (`unreadVerdictSentence`) is `blocked`, for
 * a person to judge, never nothing. `undefined` when there is nothing to tell
 * (no verdict line, not failed, and no runner to end).
 */
export function pendingSettle(rec: RunRecord, verdictLine: string | undefined, exitedOk: boolean): PendingSettle | undefined {
  const said = parseVerdict(verdictLine);
  const verdict = said
    ? verdictForExit(said, exitedOk, rec.exitCode)
    : rec.status === "failed"
      ? { status: "failed" as const, sentence: deadRunSentence(rec) }
      : verdictLine?.trim()
        ? { status: "blocked" as const, sentence: unreadVerdictSentence(verdictLine) }
        : undefined;
  if (!verdict && !runEndHeaders(rec)) return undefined;
  const exit = runExit(rec);
  return {
    process: rec.process,
    claudeSessionId: rec.claudeSessionId,
    ...(rec.program ? { program: rec.program } : {}),
    ...(verdict ? { verdict } : {}),
    ...(exit ? { exit } : {}),
    key: `result:${rec.sessionId}:${rec.process ?? rec.launchedAt ?? rec.startedAt}`,
    attempts: 0,
  };
}
