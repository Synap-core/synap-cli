/**
 * How a template says its wake is RUN (`run`, beside `wake`): the arguments
 * that name a conversation, resume one, give it the pod's MCP config and keep
 * an untrusted folder's own config out, and where the run's verdict is read.
 * With it `synap worker` runs any program by its recipe, without knowing it.
 *
 * The pod serves it and it becomes arguments of a program run here, so it is
 * read strictly (`parseRunSpec`) and recorded with the command the person
 * agreed to (`recordedRun`, `lib/command-pin.ts`). Pure.
 *
 * Mirrors `agentRunSchema` of the pod's leaf `@synap-core/types/agent-template`.
 * TODO(@synap-core/types/agent-template): import it once a published types
 * release carries it.
 */

import { foldRunEvent, type RunEnd } from "../commands/worker-run-stream.js";
import { parseVerdict } from "../commands/worker-run-report.js";

export const RUN_OUTPUTS = ["stream-json", "text"] as const;
export const RUN_VERDICT_SOURCES = ["worker-result-line", "exit-code"] as const;
/** The one placeholder each list holds; `isolateArgs` are fixed. */
const RUN_LISTS = { sessionArgs: "sessionId", resumeArgs: "resumeId", mcpArgs: "mcpConfig", isolateArgs: null } as const;
type RunList = keyof typeof RUN_LISTS;

export interface AgentRunSpec extends Partial<Record<RunList, string[]>> {
  output: (typeof RUN_OUTPUTS)[number];
  verdict: (typeof RUN_VERDICT_SOURCES)[number];
}

/** Control characters: a line break or a terminal escape would hide an argument from the person who accepts the command. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
/**
 * What a program may do without asking belongs in `wake.args`, never in a list
 * about conversations. These words catch a slip, not a determined author: the
 * recorded command is the guard.
 */
const PERMISSION_WORDS = /danger|yolo|bypass|permission|approv|full-auto|allow-all|no-sandbox/i;

/**
 * `run` read strictly; `undefined` when the template has none. THROWS on
 * anything this synap cannot follow exactly. A list must hold its own
 * placeholder: `--continue` alone would resume whichever conversation came
 * last, another session's included. An unknown key does nothing here.
 */
export function parseRunSpec(slug: string, raw: unknown): AgentRunSpec | undefined {
  if (raw == null) return undefined;
  const bad = (why: string) =>
    new Error(`The agent template "${slug}" says how it runs in a way this synap cannot follow: ${why}. Update synap (npm install -g @synap-core/cli@latest), or fix the template.`);
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad("`run` is not a block");
  const r = raw as Record<string, unknown>;
  const oneOf = <T extends string>(key: string, values: readonly T[]): T => {
    if (!values.includes(r[key] as T)) throw bad(`run.${key} must be ${values.join(" or ")}`);
    return r[key] as T;
  };
  const run: AgentRunSpec = { output: oneOf("output", RUN_OUTPUTS), verdict: oneOf("verdict", RUN_VERDICT_SOURCES) };
  for (const [list, own] of Object.entries(RUN_LISTS) as Array<[RunList, string | null]>) {
    const args = r[list];
    if (args == null || (Array.isArray(args) && !args.length)) continue;
    if (!Array.isArray(args) || !args.every((a): a is string => typeof a === "string")) throw bad(`run.${list} is not a list of arguments`);
    if (args.some((a) => CONTROL.test(a))) throw bad(`run.${list} holds characters that cannot be seen`);
    const names = args.flatMap((a) => [...a.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]));
    const stray = names.find((n) => n !== own);
    if (stray !== undefined) throw bad(`run.${list} cannot use {${stray}}`);
    if (own && !names.length) throw bad(`run.${list} does not say where {${own}} goes`);
    const permission = args.find((a) => PERMISSION_WORDS.test(a));
    if (permission) throw bad(`run.${list} holds "${permission}", which changes what the program may do; that belongs in wake.args`);
    run[list] = args;
  }
  return run;
}

/**
 * What the computer's record keeps of `run`, in one fixed order. `undefined`
 * for a run that adds no argument and is read as one without `run` is: the
 * record, and its fingerprint, are then those of the wake alone.
 */
export function recordedRun(run: AgentRunSpec | undefined): AgentRunSpec | undefined {
  if (!run) return undefined;
  const lists = (Object.keys(RUN_LISTS) as RunList[]).filter((l) => run[l]);
  if (!lists.length && run.output === "text" && run.verdict === "worker-result-line") return undefined;
  return { output: run.output, verdict: run.verdict, ...Object.fromEntries(lists.map((l) => [l, run[l]])) };
}

/** `run` in words, after the command a person is asked to accept; "" when it adds nothing. */
export function shownRun(run: AgentRunSpec | undefined): string {
  const r = recordedRun(run);
  if (!r) return "";
  const said: Array<[string, string[] | undefined]> = [
    ["every run", r.mcpArgs],
    ["in a folder you do not trust", r.isolateArgs],
    ["new conversation", r.sessionArgs],
    ["resume", r.resumeArgs],
  ];
  return ` (${[
    ...said.flatMap(([when, args]) => (args ? [`${when}: ${args.join(" ")}`] : [])),
    `read as ${r.output}`,
    r.verdict === "exit-code" ? "done when it exits 0" : "done when its last lines say so",
  ].join("; ")})`;
}

/** An id a program printed becomes an argument of its next run: plain, and never an option. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const plainConversationId = (id: string | undefined): string | undefined => (id && PLAIN_ID.test(id) ? id : undefined);

/**
 * The arguments `run` adds AFTER the wake's own (its prompt keeps its place):
 * the MCP config, the isolation of an untrusted folder, then the conversation.
 */
export function runArgs(run: AgentRunSpec | undefined, p: { sessionId: string; resumeId?: string; mcpConfig: string; trusted: boolean }): string[] {
  if (!run) return [];
  const fill = (args: string[] | undefined, name: string, value: string) => (args ?? []).map((a) => a.split(`{${name}}`).join(value));
  return [
    ...fill(run.mcpArgs, "mcpConfig", p.mcpConfig),
    ...(p.trusted ? [] : (run.isolateArgs ?? [])),
    ...(p.resumeId ? fill(run.resumeArgs, "resumeId", p.resumeId) : fill(run.sessionArgs, "sessionId", p.sessionId)),
  ];
}

/** Folds a stream-json stdout, however its chunks are cut; a line that is not an event is skipped. */
export function streamReader(): { push(text: string): void; end(): RunEnd } {
  let buffered = "";
  let end: RunEnd = {};
  const fold = (line: string) => {
    try {
      end = foldRunEvent(end, JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Not an event (a partial or plain line): kept in the run log, never read for a verdict.
    }
  };
  return {
    push(text) {
      const lines = (buffered + text).split("\n");
      buffered = lines.pop() ?? "";
      lines.forEach(fold);
    },
    end() {
      if (buffered.trim()) fold(buffered);
      buffered = "";
      return end;
    },
  };
}

/** How many last lines may hold the verdict: the answer's end, and a program's own short footer after it. */
const VERDICT_LINES = 5;

/**
 * The verdict line of a run read by its template, from what it ANSWERED (a
 * stream's final answer, or a text program's stdout). Its line must start with
 * WORKER-RESULT and be among the last ones: a file the run printed on its way,
 * or a sentence that quotes the line, is not its verdict. Text has a limit this
 * cannot lift: a program that prints such a line last is believed.
 *
 * `exit-code`: a clean exit is the `done`, unless the run itself said `blocked`
 * or `failed`; a non-zero exit is never one.
 */
export function readVerdict(run: AgentRunSpec, answer: string, exitedOk: boolean, tail: string): string | undefined {
  const last = answer.split(/\r?\n/).filter((l) => l.trim()).slice(-VERDICT_LINES);
  const said = last.flatMap((l) => /^[\s*_`#>-]*WORKER-RESULT:[*_`]*\s*(.+)$/.exec(l)?.[1].trim() ?? []).at(-1);
  if (run.verdict === "worker-result-line") return said;
  const status = parseVerdict(said)?.status;
  if (status === "blocked" || status === "failed") return said;
  return exitedOk ? `done — ${tail || "it exited 0 and printed nothing"}` : undefined;
}

/** The longest time limit a template may set: a day. */
const MAX_RUN_SECONDS = 24 * 60 * 60;

/** A template's `timeoutSeconds` in ms, at most a day (a longer timer would overflow and fire at once); `undefined` for none or one that is not a positive whole number. */
export function runTimeLimitMs(seconds: unknown): number | undefined {
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds, MAX_RUN_SECONDS) * 1000 : undefined;
}
