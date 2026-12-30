/**
 * `synap waker` — this computer's WAKER (plan v2 slice 4; finding 252fef7b):
 * it starts this computer's agents when work is handed to them, so an agent
 * no worker runs reads "Can wake" on the pod instead of "Nothing can start it".
 *
 * One loop on the COMPUTER's key, a long-poll (plan c9b5b7ac D2a):
 *   GET /api/hub/computers/me/wakes/wait?since=<cursor>  (X-Synap-Runner: synap-waker/<v>)
 * answered as soon as the pod has news for this waker, else after about 50 s;
 * a pod without it (older) is polled every 30 s on GET /api/hub/computers/me/wakes.
 * That read is the computer's wake lease (the pod counts the waker online for
 * 2 min after it). The answer is the agents on this computer that the pod's
 * wake rule reads `can_wake` AND that have work handed to them. For each one
 * saved here (`~/.synap`), the waker starts `synap worker --agent <name>
 * --once`, which runs the work and exits; its engine pin (synap worker) still
 * decides what may run. The waker decides nothing about the work itself.
 *
 * When it starts an agent: a handed session it has not started it for yet, or
 * one whose mark the pod moved (new input, a pod wake); on a pod without the
 * long-poll also again after {@link REWAKE_MS} while work stays handed
 * (follow-ups in the room). Never two workers for one agent at a time.
 *
 * Beside the poll it runs this computer's HOST RUNNER on the same key
 * (`lib/host/runner.ts`): installs from the pod, and `agent_add`, an agent a
 * person adds to this computer from pod admin (`lib/host/agent-add.ts`;
 * founder decision 6d3306dd: one install command, then everything from pod
 * admin). `synap init` installs the waker's service by default.
 *
 * The pod's "Wakes agents" switch is the person's: off, the list is empty and
 * says so. `synap waker install` runs the waker as a service: a launchd login
 * service on a Mac (the same machinery as `synap worker install`), a systemd
 * user unit on Linux (a server such as CT112, finding 9e274902). It opens the
 * computer's page in pod admin when the switch is off.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clientHeader, wakerRunnerHeader } from "../lib/conversation-headers.js";
import { listAgents, savedAgentsById } from "../lib/agents-config.js";
import { liveHolder, takeProcessFile } from "../lib/process-group.js";
import { cliOutdatedOf, CliOutdatedError, OUTDATED_POLL_MS } from "../lib/cli-outdated.js";
import { compareVersions } from "../lib/cli-version.js";
import { parseInterval, REWAKE_MS } from "./worker-timeouts.js";
import { TRUSTED_FOLDERS_ENV, WAKER_HOSTS_ENV, WOKEN_FOR_ENV } from "./waker-env.js";
import { liveRunsHere, loadWakerWoken, refusedMarks, refusedSessionIds, saveWakerWoken, wakeMark } from "./worker-state.js";
import { outputTail, scrubRunOutput } from "./worker-run-report.js";
import { itemIdempotencyKey } from "../lib/idempotency-key.js";
import { ERROR_MARK } from "../utils/logger.js";
import type { McpCallClient } from "../lib/mcp-call.js";

export { TRUSTED_FOLDERS_ENV, WAKER_HOSTS_ENV };

/** How often the waker polls (and renews its lease) a pod without the long-poll. */
export const WAKER_INTERVAL_MS = 30_000;
/**
 * The long-poll (`/computers/me/wakes/wait`, backend#2157): each call waits up
 * to this long for news (the pod takes 1-90 s) and renews the lease while it waits.
 */
export const WAKER_LONG_POLL_SECONDS = 50;
/** A pod that said it has no long-poll is asked again this often: it may have been updated since. */
export const WAKER_LONG_POLL_REPROBE_MS = 60 * 60_000;
/** The least time between two long-polls: a pod that answers at once every time is never asked in a loop. */
export const WAKER_LONG_POLL_GAP_MS = 1_000;
/**
 * The pod counts the waker online for 2 min after a poll; past 60 s a single
 * slow poll lets the lease lapse and the computer flaps offline. Below 5 s the
 * waker only loads the pod.
 */
export const WAKER_MIN_INTERVAL_MS = 5_000;
export const WAKER_MAX_INTERVAL_MS = 60_000;
/** Back-off after failed polls never waits longer than this. */
export const WAKER_MAX_BACKOFF_MS = 10 * 60_000;
/** How often a running waker looks at which synap is installed (read-only and cheap; a tick is a long-poll). */
export const WAKER_STALE_CHECK_MS = 10 * 60_000;
/** The launchd label of this computer's waker service. */
export const WAKER_LABEL = "live.synap.waker";

export interface WakeAgent {
  agentUserId: string;
  name: string | null;
  /**
   * `running`: a live runner already works that session for this agent (the pod's
   * `session_runners`): it wakes nothing. Absent from an older pod's items.
   */
  sessions: Array<{
    id: string;
    resume?: boolean;
    running?: boolean;
    /** When the agent was last put on it (ISO, pod clock). Absent from an older pod's items. */
    handedAt?: string;
    /**
     * When the newest input for the agent reached it (an answer, the person's words in its room, a hand-off
     * post, a decided proposal; ISO, pod clock), null when none. Absent from an older pod's items.
     */
    signalAt?: string | null;
  }>;
}

export interface WakeList {
  computer: {
    id: string;
    name: string | null;
    /** The person's "Update automatically" switch for this computer (absent: off). */
    autoUpdate?: boolean;
    /** Folders whose project settings a run may load, beside the worker's own `--cwd` and work root (null or absent: none added). */
    trustedFolders?: string[] | null;
  };
  wakesAgents: boolean;
  leaseMs: number;
  agents: WakeAgent[];
  unreadable: string[];
  why?: string;
}

const wakesUrl = (podUrl: string, rest = "") => `${podUrl.replace(/\/+$/, "")}/api/hub/computers/me/wakes${rest}`;
const wakerHeaders = (computerKey: string) => ({
  Authorization: `Bearer ${computerKey}`,
  ...clientHeader("synap-waker"),
  ...wakerRunnerHeader(),
});

/** The pod's answer for this computer. THROWS on any refusal or unreadable body: a failed read is not an empty list. */
export async function fetchWakeList(
  podUrl: string,
  computerKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<WakeList> {
  const res = await fetchImpl(wakesUrl(podUrl), { headers: wakerHeaders(computerKey), signal: AbortSignal.timeout(20_000) });
  return readWakeList(res, await res.text());
}

/** How a long-poll ended (the pod's `wait`): `changed` = it has news for the waker; `nextSince` is the next call's `since`. */
export interface WakeWait {
  status: "changed" | "timeout";
  nextSince: string;
  waitedSeconds: number;
}

/**
 * The long-poll of the list (plan c9b5b7ac D2a, backend#2157): the same caller,
 * lease and list, answered as soon as the pod has news for this waker after
 * `since` (new input or a new hand on a session nobody runs, an event the wake
 * rule rings, the list or the "Wakes agents" switch changing), else after
 * {@link WAKER_LONG_POLL_SECONDS}. With no `since` (a waker that just started)
 * it answers within a second, with the cursor for the next call. NULL when the
 * pod has no long-poll: 404 or 405, or the 403 `GRANT_DOOR_UNSUPPORTED` of an
 * older pod's key fence (a computer's key is a scoped key, and that pod's fence
 * admits only the plain list); the caller polls the plain list. THROWS as
 * {@link fetchWakeList} does, and on an answer with no cursor. `stop` ends the
 * wait at once (the waker is stopping, or a worker it started exited).
 */
export async function waitWakeList(
  podUrl: string,
  computerKey: string,
  since: string | null,
  fetchImpl: typeof fetch = fetch,
  stop?: AbortSignal
): Promise<{ list: WakeList; wait: WakeWait } | null> {
  const query = since ? `?waitSeconds=${WAKER_LONG_POLL_SECONDS}&since=${encodeURIComponent(since)}` : "?waitSeconds=1";
  const timeout = AbortSignal.timeout((WAKER_LONG_POLL_SECONDS + 20) * 1000);
  const res = await fetchImpl(wakesUrl(podUrl, `/wait${query}`), {
    headers: wakerHeaders(computerKey),
    signal: stop && typeof AbortSignal.any === "function" ? AbortSignal.any([timeout, stop]) : timeout,
  });
  if (res.status === 404 || res.status === 405) return null;
  const text = await res.text();
  if (res.status === 403 && /"code"\s*:\s*"GRANT_DOOR_UNSUPPORTED"/.test(text)) return null;
  const list = readWakeList(res, text);
  const wait = (list as { wait?: Partial<WakeWait> }).wait;
  if (!wait || typeof wait.nextSince !== "string" || (wait.status !== "changed" && wait.status !== "timeout")) {
    throw new Error(`the pod's long-poll answer carries no wait cursor: ${text.slice(0, 160)}`);
  }
  return { list, wait: wait as WakeWait };
}

/** One answer of the wake list, read: THROWS on a refusal (426 as {@link CliOutdatedError}) or a body that is not one. */
function readWakeList(res: Response, text: string): WakeList {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`the pod answered ${res.status} with a body that is not JSON: ${text.slice(0, 160)}`);
  }
  // Too old for the pod: its own error, so the waker stops starting work and says `synap update` (plan d8d386c6 §2).
  const outdated = cliOutdatedOf(res.status, body);
  if (outdated) throw new CliOutdatedError(outdated);
  if (!res.ok) {
    const b = body as { error?: string; code?: string };
    if (res.status === 404) {
      throw new Error("this pod has no waker door yet (it is older than the waker): update the pod, then start the waker again");
    }
    throw new Error(`the pod refused the waker (${res.status}${b.code ? ` ${b.code}` : ""}): ${b.error ?? text.slice(0, 160)}`);
  }
  const list = body as Partial<WakeList>;
  if (!list.computer || !Array.isArray(list.agents) || typeof list.wakesAgents !== "boolean") {
    throw new Error(`the pod's waker answer is not one: ${text.slice(0, 160)}`);
  }
  return { unreadable: [], leaseMs: 0, ...list } as WakeList;
}

/** What the waker remembers between polls, per agent. */
export interface WokenRecord {
  /** Sessions it was started for. */
  sessions: string[];
  /** When it was last started (ms). */
  at: number;
  /** Each of those sessions' {@link wakeMark} then: one the pod marks differently since is new input. */
  marks?: Record<string, string>;
  /**
   * Once its worker exited: those of `sessions` it launched no run of (it failed, could not read the session,
   * found no Claude account with room), all of them when that cannot be told. Retried after REWAKE_MS, also
   * on a long-poll pod. Absent while the worker runs.
   */
  unlaunched?: string[];
}

export interface WakePlan {
  /** Agents to start now: their local name. */
  start: Array<{ agentUserId: string; name: string; reason: string }>;
  /** Agents the pod wants woken that are not saved on this computer. */
  notSaved: string[];
}

/**
 * Which agents to start now. Pure. An agent already running a worker is
 * skipped; one saved under no name here is reported, never guessed. A session
 * the agent's worker refused (`refused`, by agent id: its `--protocols` do not
 * take it) wakes nothing: an agent whose only handed sessions it refused is not started.
 * Nor does a session the pod says a live runner already works (`running`): the dedupe
 * is per session, so another session handed to the same agent still starts it.
 * Nor a session whose run on this computer ended and was said to (`ended`, by agent id:
 * session id → its {@link wakeMark} then; its worker's `endedSessionIds`), while the pod's
 * mark is the same: a session that turned into a `resume` item since, was handed to the agent
 * again (`handedAt`, finding caf1e9cf) or got new input for it (`signalAt`: an answer, the
 * person's words, a hand-off post, a decided proposal; finding f426e7ef) wakes it again.
 * A session it was already woken for whose mark moved since (`WokenRecord.marks`) wakes it
 * at once, never after REWAKE_MS: the person's answer restarts the agent within one poll.
 * A second stale→resume with the same flag and `handedAt` is NOT seen here (`quietSince`
 * is not in the mark: it moves with the agent's own posts), so it waits for the stamp to
 * lapse (ENDED_REWAKE_MS) or for other work to wake the agent.
 * `longPoll`: the pod has the long-poll, so it moves the mark for every wake it means
 * (a fired wake Wait counts as input, backend#2159): the timed re-wake after REWAKE_MS is
 * only for a session the agent's last worker launched no run of (`WokenRecord.unlaunched`).
 */
export function planWakes(
  list: WakeList,
  ctx: {
    saved: Map<string, string>;
    running: ReadonlySet<string>;
    woken: Map<string, WokenRecord>;
    now: number;
    refused?: ReadonlyMap<string, ReadonlySet<string>>;
    /** Per agent, the mark a GitHub refusal was made under: a session whose mark moved is not skipped. */
    refusedMarks?: ReadonlyMap<string, ReadonlyMap<string, string>>;
    ended?: ReadonlyMap<string, ReadonlyMap<string, string>>;
    longPoll?: boolean;
  }
): WakePlan {
  const plan: WakePlan = { start: [], notSaved: [] };
  if (!list.wakesAgents) return plan;
  for (const a of list.agents) {
    const refused = ctx.refused?.get(a.agentUserId);
    const refusedMarks = ctx.refusedMarks?.get(a.agentUserId);
    const ended = ctx.ended?.get(a.agentUserId);
    const sessions = a.sessions.filter(
      (s) => s.running !== true && !(refused?.has(s.id) && !(refusedMarks?.has(s.id) && refusedMarks.get(s.id) !== wakeMark(s))) && !(ended?.has(s.id) && ended.get(s.id) === wakeMark(s))
    );
    if (!sessions.length || ctx.running.has(a.agentUserId)) continue;
    const name = ctx.saved.get(a.agentUserId);
    if (!name) {
      plan.notSaved.push(a.name ?? a.agentUserId);
      continue;
    }
    const before = ctx.woken.get(a.agentUserId);
    const fresh = sessions.filter((s) => !before?.sessions.includes(s.id));
    const moved = sessions.filter((s) => before?.sessions.includes(s.id) && before.marks?.[s.id] !== undefined && before.marks[s.id] !== wakeMark(s));
    if (fresh.length) {
      plan.start.push({ agentUserId: a.agentUserId, name, reason: `handed ${fresh.map((s) => s.id.slice(0, 8)).join(", ")}` });
    } else if (moved.length) {
      plan.start.push({ agentUserId: a.agentUserId, name, reason: `new input on ${moved.map((s) => s.id.slice(0, 8)).join(", ")}` });
    } else if (
      before &&
      ctx.now - before.at >= REWAKE_MS &&
      (!ctx.longPoll || before.unlaunched === undefined || sessions.some((s) => before.unlaunched!.includes(s.id)))
    ) {
      plan.start.push({ agentUserId: a.agentUserId, name, reason: "work still handed: checking for follow-ups" });
    }
  }
  return plan;
}

/** `--interval`, refused outside {@link WAKER_MIN_INTERVAL_MS}..{@link WAKER_MAX_INTERVAL_MS}. */
export function parseWakerInterval(
  raw: string | undefined,
  parse: (raw: string | undefined, fallbackMs: number) => number
): number {
  const ms = parse(raw, WAKER_INTERVAL_MS);
  if (ms < WAKER_MIN_INTERVAL_MS || ms > WAKER_MAX_INTERVAL_MS) {
    throw new Error(
      `--interval ${raw} is outside 5s to 60s: the pod counts the waker online for 2 min after each poll, so it must ask well inside that`
    );
  }
  return ms;
}

export interface WakerDeps {
  podUrl: string;
  computerKey: string;
  /**
   * Starts `synap worker --agent <name> --once`, with the computer's trusted
   * folders when the pod said them; `done` resolves when it exits, `stop` asks it to end.
   */
  startWorker: (
    name: string,
    run?: { trustedFolders?: string[] | null; wokenFor?: { name: string; sessions: string[] } }
  ) => StartedWorker;
  /**
   * The sessions whose run the agent `name`'s worker launched at or after
   * `sinceMs` (its state file); THROWS when that cannot be read. Tells "did not
   * start" from "stopped" in the room line.
   */
  launched?: (name: string, sinceMs: number) => ReadonlySet<string>;
  /**
   * Says ONE line in the room of a session the agent `name` was woken for, as
   * that agent (its own saved key), once per `idempotencyKey`. Used when its
   * worker exits before it starts the work, so the session says why. THROWS
   * when it could not: the waker says that in its log.
   */
  tellRoom?: (name: string, sessionId: string, line: string, idempotencyKey: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  saved?: () => Map<string, string>;
  /** The sessions a saved agent's worker refused by protocol (its state file); THROWS when that cannot be read. */
  refused?: (name: string) => ReadonlySet<string>;
  /**
   * The pod's mark ({@link wakeMark}) each GitHub refusal that stands was made under (the worker's `refusedMarks`):
   * a session whose mark has moved is woken at once, whatever the refusal's back-off. THROWS when it cannot be read.
   */
  refusedMarks?: (name: string) => ReadonlyMap<string, string>;
  /**
   * What the waker remembered of the agents it woke, as the last waker process saved it (`loadWakerWoken`): a restart
   * is then not "fresh" for every handed session. Absent: no memory kept.
   */
  loadWoken?: () => Record<string, WokenRecord>;
  /** Keeps the waker's memory (`saveWakerWoken`, atomic), after a tick changed it. A throw is said once, never fails a tick. */
  saveWoken?: (woken: Record<string, WokenRecord>) => void;
  /**
   * The sessions whose run on this computer ended and was said to (its worker's `endedSessionIds`: session id →
   * its {@link wakeMark} then); THROWS when that cannot be read. `longPoll`: this poll was the pod's long-poll
   * (its stamps then stand until the mark moves, never lapse).
   */
  ended?: (name: string, longPoll: boolean) => ReadonlyMap<string, string>;
  /** Ends a long-poll in flight at once (the waker is stopping). */
  signal?: AbortSignal;
  now?: () => number;
  say?: (line: string) => void;
  /** Called after each good poll with what the pod said ("Wakes agents"); the device report rides here. Never awaited. */
  onPoll?: (list: WakeList) => void;
  /**
   * Runs `synap update` for a computer whose person switched "Update
   * automatically" on, when the pod refused this synap as too old and none of
   * the waker's workers runs. Not awaited by the poll. It decides itself
   * whether one is due (at most once an hour, never while work runs here: `runAutoUpdate`).
   */
  autoUpdate?: () => Promise<void>;
  /** The synap version this waker process runs. With `installedVersion`, turns on the "restart me" notice. */
  runningVersion?: string;
  /** The version of the synap installed now (read from disk, not from this process); null when it cannot be read. */
  installedVersion?: () => string | null;
}

/**
 * The notice a waker says when the synap installed here is newer than the one it runs,
 * or null (same, older, or either not a version: unknown is never "stale"). It says it, never restarts itself.
 */
export function staleWakerLine(running: string, installed: string | null): string | null {
  if (!installed) return null;
  const cmp = compareVersions(installed, running);
  if (cmp === null || cmp <= 0) return null;
  return `this waker runs ${running}; ${installed} is installed: run \`synap waker restart\``;
}

/** A worker the waker started. */
export interface StartedWorker {
  done: Promise<number | null>;
  stop?: () => void;
  /** The last line it wrote on stderr (why it stopped), once it has exited; null = it wrote none. */
  lastError?: () => string | null;
}

/**
 * Why a worker that exited `code` stopped, for the waker's log and the
 * session's room: the reason its stderr gave (`stderrReasonKeeper`), scrubbed
 * and capped. A command waiting for the person's yes is said whole: they cannot
 * answer for half of it. `null` when it ended well, was stopped (no code), or said nothing.
 */
export function workerExitReason(code: number | null, lastError: string | null | undefined): string | null {
  if (code === null || code === 0 || !lastError) return null;
  const whole = /^(?:\w+Error: )?This computer has not accepted /.test(lastError);
  return outputTail(scrubRunOutput(lastError, []), whole ? Infinity : WORKER_EXIT_REASON_MAX) || null;
}

/** The same pod, whatever the case of its host or a trailing slash. */
const samePod = (a: string, b: string) => a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

/**
 * ONE room line as the saved agent `name`, with its own key, on its OWN pod
 * (`agentPodUrl`), and only when that is the waker's pod: an agent saved for
 * another pod is never sent this pod's session (THROWS, the waker logs it).
 * The line is scrubbed of the agent's key before it leaves.
 */
export async function postAsAgent(
  input: { name: string; wakerPodUrl: string; sessionId: string; line: string; idempotencyKey: string },
  deps: {
    profile?: (name: string) => { apiKey: string; podName: string } | null;
    podUrlOf?: (profile: { podName: string }) => string;
    mcpFor?: (podUrl: string, apiKey: string) => McpCallClient;
  } = {}
): Promise<void> {
  const profile = deps.profile ?? (await import("../lib/agents-config.js")).savedAgentProfile;
  const podUrlOf = deps.podUrlOf ?? (await import("../lib/hub-client.js")).agentPodUrl;
  const agent = profile(input.name);
  if (!agent?.apiKey) throw new Error(`no key is saved for ${input.name} on this computer`);
  const agentPod = podUrlOf(agent);
  if (!agentPod || !samePod(agentPod, input.wakerPodUrl)) {
    throw new Error(`${input.name} is saved for ${agentPod || "no pod"}, not ${input.wakerPodUrl}: nothing was posted`);
  }
  const mcp = deps.mcpFor
    ? deps.mcpFor(agentPod, agent.apiKey)
    : (await import("../lib/mcp-call.js")).createMcpClient({
        url: `${agentPod.replace(/\/+$/, "")}/mcp`,
        apiKey: agent.apiKey,
        clientName: `synap-waker/${input.name}`,
      });
  const { postSessionRoomLine } = await import("./worker.js");
  await postSessionRoomLine(mcp, input.sessionId, scrubRunOutput(input.line, [agent.apiKey]), input.idempotencyKey);
}

/** The longest exit reason said in a room line. */
export const WORKER_EXIT_REASON_MAX = 400;

/**
 * The room line for an agent whose worker stopped with an error: who, where,
 * and why in its worker's own words. "did not start" only when it is known
 * that no run of that session launched; otherwise "stopped".
 */
export function stoppedLine(agent: string, computer: string | null, why: string, notLaunched: boolean): string {
  return `${agent} ${notLaunched ? "did not start" : "stopped"}${computer ? ` on ${computer}` : ""}: ${why}`;
}

export interface Waker {
  /**
   * `longPoll`: the list came from the pod's long-poll. `paced`: that long-poll waited for news itself (it
   * timed out after waiting, or its cursor moved), so the next one may follow at once; otherwise the loop
   * waits its interval (a pod that answers at once with the same cursor is never asked in a loop).
   */
  tick(): Promise<{ wakesAgents: boolean; started: string[]; longPoll?: boolean; paced?: boolean }>;
  waitForWorkers(): Promise<void>;
  /** Asks every worker it started to end, then waits for them. */
  stopWorkers(): Promise<void>;
}

export function createWaker(deps: WakerDeps): Waker {
  const now = deps.now ?? Date.now;
  const say = deps.say ?? ((l: string) => console.log(`[synap-waker] ${new Date().toISOString()} ${l}`));
  const saved = deps.saved ?? savedAgentsById;
  const running = new Map<string, Promise<number | null>>();
  const stoppers = new Map<string, () => void>();
  const woken = new Map<string, WokenRecord>();
  try {
    for (const [id, r] of Object.entries(deps.loadWoken?.() ?? {})) woken.set(id, r);
  } catch (err) {
    say(`the waker's memory could not be read (${(err as Error).message}); every handed session is new to it`);
  }
  let wokenSaved = JSON.stringify(Object.fromEntries(woken));
  const said = new Set<string>();
  const sayOnce = (key: string, line: string) => {
    if (said.has(key)) return;
    said.add(key);
    say(line);
  };
  /**
   * Keeps the memory when it changed: only sessions the pod still hands are kept (an agent the poll names, its handed
   * sessions; an agent the pod says it could not read is kept as it was), so it stays as small as the handed work.
   */
  const persistWoken = (list: WakeList) => {
    if (!deps.saveWoken) return;
    const handed = new Map(list.agents.map((a) => [a.agentUserId, new Set(a.sessions.map((s) => s.id))]));
    const out: Record<string, WokenRecord> = {};
    for (const [id, r] of woken) {
      const keep = handed.get(id);
      if (!keep && !list.unreadable.includes(id)) continue;
      if (!keep) {
        out[id] = r;
        continue;
      }
      const sessions = r.sessions.filter((x) => keep.has(x));
      out[id] = {
        ...r,
        sessions,
        ...(r.marks ? { marks: Object.fromEntries(Object.entries(r.marks).filter(([k]) => keep.has(k))) } : {}),
        ...(r.unlaunched ? { unlaunched: r.unlaunched.filter((x) => keep.has(x)) } : {}),
      };
    }
    const text = JSON.stringify(out);
    if (text === wokenSaved) return;
    try {
      deps.saveWoken(out);
      wokenSaved = text;
    } catch (err) {
      sayOnce(`woken-save:${(err as Error).message}`, `the waker's memory could not be kept (${(err as Error).message}); a restart wakes every handed session again`);
    }
  };
  /** "Update automatically", as the last good poll said it (a refusal may say it too). */
  let autoUpdate = false;
  /** An automatic update is under way. */
  let updating = false;
  /** The long-poll's cursor: the last answer's `wait.nextSince` (null before the first). */
  let since: string | null = null;
  /** When the pod last said it has no long-poll (ms); null: it has one, or was not asked yet. */
  let noLongPollAt: number | null = null;
  /** The long-poll in flight: a worker that exits ends it, so what its end changed is asked for at once. */
  let inFlight: AbortController | null = null;
  let staleCheckedAt: number | null = null;
  /** Once per {@link WAKER_STALE_CHECK_MS}: is a newer synap installed than the one this waker runs? Said once per installed version. */
  const checkStale = () => {
    if (!deps.runningVersion || !deps.installedVersion) return;
    if (staleCheckedAt !== null && now() - staleCheckedAt < WAKER_STALE_CHECK_MS) return;
    staleCheckedAt = now();
    try {
      const installed = deps.installedVersion();
      const line = staleWakerLine(deps.runningVersion, installed);
      if (line) sayOnce(`stale:${installed}`, line);
    // empty-ok: a notice that cannot be worked out is no notice; it never fails a tick
    } catch {
    }
  };
  return {
    async tick() {
      checkStale();
      let list: WakeList;
      let longPoll = false;
      let paced = false;
      try {
        const asks = noLongPollAt === null || now() - noLongPollAt >= WAKER_LONG_POLL_REPROBE_MS;
        let waited: Awaited<ReturnType<typeof waitWakeList>> = null;
        if (asks) {
          const own = (inFlight = new AbortController());
          const stop = deps.signal && typeof AbortSignal.any === "function" ? AbortSignal.any([deps.signal, own.signal]) : own.signal;
          try {
            waited = await waitWakeList(deps.podUrl, deps.computerKey, since, deps.fetchImpl, stop);
          } catch (err) {
            // Ended by a worker's exit, not by the stop: asked again at once, nothing planned on no answer.
            if (own.signal.aborted && !deps.signal?.aborted) return { wakesAgents: true, started: [], longPoll: true, paced: true };
            throw err;
          } finally {
            if (inFlight === own) inFlight = null;
          }
        }
        if (waited) {
          list = waited.list;
          paced = waited.wait.status === "timeout" ? waited.wait.waitedSeconds >= 1 : waited.wait.nextSince !== since;
          since = waited.wait.nextSince;
          noLongPollAt = null;
          longPoll = true;
          said.delete("no-long-poll");
        } else {
          if (asks) {
            noLongPollAt = now();
            sayOnce("no-long-poll", "this pod has no long-poll yet (it is older than this synap): polling it instead, and asking again every hour");
          }
          list = await fetchWakeList(deps.podUrl, deps.computerKey, deps.fetchImpl);
        }
      } catch (err) {
        if (!(err instanceof CliOutdatedError)) throw err;
        // Too old: nothing is started (the workers would be refused too); said once, while it lasts.
        sayOnce("outdated", err.message);
        // Updated on its own only while none of its workers runs (the restart would stop them), off this
        // poll so the lease keeps going, one at a time.
        if ((err.outdated.autoUpdate ?? autoUpdate) && deps.autoUpdate && running.size === 0 && !updating) {
          updating = true;
          void deps
            .autoUpdate()
            .catch((e: Error) => say(`the automatic update failed: ${e.message}`))
            .finally(() => {
              updating = false;
            });
        }
        throw err;
      }
      said.delete("outdated");
      autoUpdate = list.computer.autoUpdate === true;
      try {
        deps.onPoll?.(list);
      // empty-ok: a device report never fails a poll
      } catch {
      }
      if (!list.wakesAgents) {
        sayOnce("off", `"Wakes agents" is off for ${list.computer.name ?? "this computer"}: nothing is started. ${list.why ?? ""}`.trim());
        return { wakesAgents: false, started: [], longPoll, paced };
      }
      said.delete("off");
      // Said once while it lasts, and again if it comes back after a good read.
      for (const key of [...said]) {
        if (key.startsWith("unreadable:") && !list.unreadable.includes(key.slice("unreadable:".length))) said.delete(key);
      }
      for (const id of list.unreadable) sayOnce(`unreadable:${id}`, `the pod could not read the work handed to agent ${id}; asking again every poll`);
      const savedNow = saved();
      const refused = new Map<string, ReadonlySet<string>>();
      const refusedMarks = new Map<string, ReadonlyMap<string, string>>();
      const ended = new Map<string, ReadonlyMap<string, string>>();
      for (const a of deps.refused || deps.ended || deps.refusedMarks ? list.agents : []) {
        const name = savedNow.get(a.agentUserId);
        if (!name) continue;
        try {
          if (deps.refused) refused.set(a.agentUserId, deps.refused(name));
          if (deps.refusedMarks) refusedMarks.set(a.agentUserId, deps.refusedMarks(name));
          if (deps.ended) ended.set(a.agentUserId, deps.ended(name, longPoll));
        } catch (err) {
          // Unreadable is not "nothing refused": said, and the agent is woken as before (its worker reads the file itself).
          sayOnce(`refused:${name}`, `${name}'s worker state could not be read (${(err as Error).message}); the sessions it refused or said ended are not skipped`);
        }
      }
      // A session its worker refuses is forgotten while the refusal stands: once it does not (the
      // refusal lapsed), it wakes the agent as new work, never only through the timed re-wake (a long-poll pod has none).
      for (const [agentUserId, ids] of refused) {
        const rec = woken.get(agentUserId);
        if (rec) rec.sessions = rec.sessions.filter((id) => !ids.has(id));
      }
      const plan = planWakes(list, { saved: savedNow, running: new Set(running.keys()), woken, now: now(), refused, refusedMarks, ended, longPoll });
      for (const n of plan.notSaved) sayOnce(`unsaved:${n}`, `${n} has work handed to it on this computer, but is not saved here: run \`synap agents add\` for it on this computer`);
      const started: string[] = [];
      for (const s of plan.start) {
        const handed = list.agents.find((a) => a.agentUserId === s.agentUserId)!;
        // A session a runner was working is not recorded: once nobody runs it, it wakes the agent at once.
        const wokenOn = handed.sessions.filter((x) => x.running !== true);
        woken.set(s.agentUserId, {
          sessions: wokenOn.map((x) => x.id),
          at: now(),
          marks: Object.fromEntries(wokenOn.map((x) => [x.id, wakeMark(x)])),
        });
        say(`starting ${s.name} (${s.reason})`);
        const record = woken.get(s.agentUserId)!;
        const wokenFor = record.sessions;
        const startedAt = now();
        const agentName = handed.name ?? s.name;
        const { done, stop, lastError } = deps.startWorker(s.name, {
          trustedFolders: list.computer.trustedFolders,
          wokenFor: { name: agentName, sessions: wokenFor },
        });
        const p = done
          .then(async (code) => {
            const why = workerExitReason(code, lastError?.());
            say(`${s.name}'s worker exited${code === null ? "" : ` ${code}`}${why ? `: ${why}` : ""}`);
            let launched: ReadonlySet<string> | null = null;
            try {
              launched = deps.launched ? deps.launched(s.name, startedAt) : null;
            } catch (err) {
              say(`${s.name}'s worker state could not be read (${(err as Error).message}); its sessions are told it stopped and retried`);
            }
            // What it launched no run of is retried after REWAKE_MS; all of it when that cannot be told.
            record.unlaunched = wokenFor.filter((id) => launched === null || !launched.has(id));
            persistWoken(list);
            // It stopped with an error: the sessions it was woken for say why, once each.
            if (why && deps.tellRoom) {
              for (const sessionId of wokenFor) {
                const line = stoppedLine(agentName, list.computer.name, why, launched !== null && !launched.has(sessionId));
                await deps
                  .tellRoom(s.name, sessionId, line, itemIdempotencyKey("worker-stopped", { sessionId, line }))
                  .catch((err: Error) => say(`session ${sessionId}: could not say why ${s.name} stopped: ${err.message}`));
              }
            }
            return code;
          })
          .finally(() => {
            running.delete(s.agentUserId);
            stoppers.delete(s.agentUserId);
            // The long-poll in flight did not see this run end: ask again now.
            inFlight?.abort();
          });
        running.set(s.agentUserId, p);
        if (stop) stoppers.set(s.agentUserId, stop);
        started.push(s.name);
      }
      persistWoken(list);
      return { wakesAgents: true, started, longPoll, paced };
    },
    async waitForWorkers() {
      while (running.size) await Promise.all([...running.values()]);
    },
    async stopWorkers() {
      for (const stop of stoppers.values()) stop();
      while (running.size) await Promise.all([...running.values()]);
    },
  };
}

/**
 * The poll loop. A long-poll that waited for news itself (`paced`) is followed
 * by the next one at once ({@link WAKER_LONG_POLL_GAP_MS}); a plain poll, or a
 * long-poll answered at once with the same cursor, waits `intervalMs`. A failed poll backs off (one interval more per
 * failure, at most {@link WAKER_MAX_BACKOFF_MS}); `signal` ends the wait at
 * once, then the workers it started are asked to end and waited for.
 */
export async function runWakerLoop(opts: {
  waker: Pick<Waker, "tick" | "waitForWorkers" | "stopWorkers">;
  intervalMs: number;
  once?: boolean;
  signal: AbortSignal;
  log?: (line: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  const log = opts.log ?? ((l: string) => console.log(`[synap-waker] ${l}`));
  const sleep = opts.sleep ?? abortableSleep;
  let failures = 0;
  while (!opts.signal.aborted) {
    let outdated = false;
    let paced = false;
    try {
      paced = (await opts.waker.tick()).paced === true;
      failures = 0;
    } catch (err) {
      // Too old for the pod: not a failed poll (the waker said it once); poll slowly until it is updated.
      outdated = err instanceof CliOutdatedError;
      // A long-poll ended by the stop is no failure.
      if (!outdated && !opts.signal.aborted) {
        failures++;
        log(`poll failed (${failures} in a row): ${(err as Error).message}`);
      }
      if (opts.once) throw err;
    }
    if (opts.once) return opts.waker.waitForWorkers();
    const wait = outdated
      ? Math.max(opts.intervalMs, OUTDATED_POLL_MS)
      : paced
        ? WAKER_LONG_POLL_GAP_MS
        : opts.intervalMs * Math.max(1, failures);
    await sleep(Math.min(wait, WAKER_MAX_BACKOFF_MS), opts.signal);
  }
  log("stopping: asking the workers it started to end");
  await opts.waker.stopWorkers();
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** An agent's name as a log file name: never a path out of the log folder. */
export function workerLogName(name: string): string {
  return `${name.replace(/[^\w.-]/g, "_").replace(/^\.+/, "_")}.log`;
}

/**
 * The real worker start: this synap, `worker --agent <name> --once`, its output in ~/.synap/waker/<name>.log.
 * `wakerHosts`: the waker's own host runner runs, so the worker runs none (`WAKER_HOSTS_ENV`); only then is
 * the mark set, never by a waker whose host runner did not start. `trustedFolders`: the computer's, as the
 * pod said them (`SYNAP_TRUSTED_FOLDERS`); absent, the worker trusts only its own `--cwd` and work root.
 */
export function spawnWorker(
  name: string,
  extraArgs: string[] = [],
  ctx: {
    nodePath?: string;
    synapPath?: string;
    home?: string;
    wakerHosts?: boolean;
    trustedFolders?: string[] | null;
    wokenFor?: { name: string; sessions: string[] };
  } = {}
): StartedWorker & { child: ChildProcess; stop: () => void; lastError: () => string | null } {
  const home = ctx.home ?? os.homedir();
  const logDir = path.join(home, ".synap", "waker");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const out = fs.openSync(path.join(logDir, workerLogName(name)), "a", 0o600);
  // stderr goes to the same log, through the waker, which keeps its last line: why a worker stopped.
  const child = spawn(
    ctx.nodePath ?? process.execPath,
    [ctx.synapPath ?? path.resolve(process.argv[1] ?? ""), "worker", "--agent", name, "--once", ...extraArgs],
    { stdio: ["ignore", out, "pipe"], env: workerEnvFromWaker(process.env, ctx.wakerHosts === true, ctx.trustedFolders, ctx.wokenFor) }
  );
  const errTail = stderrReasonKeeper();
  child.stderr?.on("data", (chunk: Buffer) => {
    fs.writeSync(out, chunk);
    errTail.push(chunk.toString("utf8"));
  });
  const done = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  }).finally(() => fs.closeSync(out));
  return { child, done, stop: () => void child.kill("SIGTERM"), lastError: errTail.last };
}

/**
 * Why a synap stopped, from its stderr fed in chunks (a line may span chunks):
 * the LAST reason line it wrote, an error line (`log.error`, marked
 * {@link ERROR_MARK}) or a `<Name>Error: …` line of a crash Node printed,
 * whichever came later (the hint, help, stack and `Node.js v…` lines after it
 * are not the reason); with none, its last other non-empty line. At most 4 KB
 * of a line is kept.
 */
export function stderrReasonKeeper(): { push: (chunk: string) => void; last: () => string | null } {
  let pending = "";
  let lastReason: string | null = null;
  let lastLine: string | null = null;
  const take = (raw: string) => {
    const line = scrubRunOutput(raw, []).trim().slice(-4096);
    if (!line) return;
    if (line.startsWith(`${ERROR_MARK} `)) lastReason = line.slice(ERROR_MARK.length + 1).trim();
    else if (/^\w*Error:/.test(line)) lastReason = line;
    else if (!/^Node\.js v\d/.test(line) && !/^at\s/.test(line)) lastLine = line;
  };
  return {
    push(chunk) {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = (lines.pop() ?? "").slice(-4096);
      for (const l of lines) take(l);
    },
    last: () => {
      if (pending) {
        take(pending);
        pending = "";
      }
      return lastReason ?? lastLine;
    },
  };
}

/**
 * How `synap waker` starts a worker: everything the waker knows for that start
 * (the computer's trusted folders, who it was woken for) reaches `spawnWorker`,
 * and through it the worker's environment.
 */
export function wakerWorkerStart(
  extraArgs: string[],
  wakerHosts: boolean,
  spawn: typeof spawnWorker = spawnWorker
): WakerDeps["startWorker"] {
  return (name, run) => spawn(name, extraArgs, { wakerHosts, trustedFolders: run?.trustedFolders, wokenFor: run?.wokenFor });
}

/**
 * The environment of a worker the waker starts: the mark that the waker hosts, only when it does, and the
 * computer's trusted folders, only when the pod said them (never one inherited from the waker's own environment).
 */
export function workerEnvFromWaker(
  env: NodeJS.ProcessEnv,
  wakerHosts: boolean,
  trustedFolders?: string[] | null,
  wokenFor?: { name: string; sessions: string[] }
): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out[WAKER_HOSTS_ENV];
  delete out[TRUSTED_FOLDERS_ENV];
  delete out[WOKEN_FOR_ENV];
  return {
    ...out,
    ...(wakerHosts ? { [WAKER_HOSTS_ENV]: "1" } : {}),
    ...(trustedFolders ? { [TRUSTED_FOLDERS_ENV]: JSON.stringify(trustedFolders) } : {}),
    ...(wokenFor ? { [WOKEN_FOR_ENV]: JSON.stringify(wokenFor) } : {}),
  };
}


// ─── the service (launchd), the same machinery as `synap worker install` ──────

/** The waker's login service: this synap, `waker`, with the person's PATH (it starts their engines). */
export function buildWakerServiceSpec(
  opts: { protocols?: string },
  ctx: { home: string; nodePath: string; synapPath: string; searchPath?: string }
): import("./worker-service.js").ServiceSpec {
  const args = [ctx.nodePath, ctx.synapPath, "waker"];
  if (opts.protocols) args.push("--protocols", opts.protocols);
  // The workers it starts look their engine up on PATH (claude, hermes, …): the person's own PATH,
  // with node's folder first and the usual system folders after. A PATH holds no secret.
  const dirs = [
    path.dirname(ctx.nodePath),
    ...(ctx.searchPath ?? "").split(path.delimiter).filter((d) => d && path.isAbsolute(d)),
    path.join(ctx.home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return {
    label: WAKER_LABEL,
    agent: "waker",
    programArguments: args,
    environment: { HOME: ctx.home, PATH: [...new Set(dirs)].join(":") },
    workingDirectory: ctx.home,
    logPath: path.join(ctx.home, ".synap", "waker", "waker.log"),
  };
}

// ─── the service on Linux: a systemd user unit ───────────────────────────────

/** The waker's systemd user unit (Linux). */
export const WAKER_UNIT = "synap-waker.service";

export function wakerUnitPath(home: string): string {
  return path.join(home, ".config", "systemd", "user", WAKER_UNIT);
}

/**
 * One ExecStart/Environment word, quoted the way systemd reads it: `%` is a
 * specifier everywhere; `$` is expanded only in ExecStart (`expandsDollar`).
 */
export function systemdWord(s: string, expandsDollar = true): string {
  let escaped = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (expandsDollar) escaped = escaped.replace(/\$/g, "$$$$");
  return /^[\w./:=@,+-]+$/.test(s) ? escaped : `"${escaped}"`;
}

/** The unit file: restarts on any exit (the waker only stops when told to), its output appended to the waker's log. */
export function renderWakerUnit(spec: import("./worker-service.js").ServiceSpec): string {
  const env = Object.entries(spec.environment).map(([k, v]) => `Environment=${systemdWord(`${k}=${v}`, false)}`);
  return [
    "[Unit]",
    "Description=Synap waker: starts this computer's agents when work is handed to them",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `ExecStart=${spec.programArguments.map((a) => systemdWord(a)).join(" ")}`,
    `WorkingDirectory=${systemdWord(spec.workingDirectory)}`,
    ...env,
    "Restart=always",
    "RestartSec=30",
    `StandardOutput=append:${spec.logPath}`,
    `StandardError=append:${spec.logPath}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs `systemctl` / `loginctl` with these args (injected in tests). */
export type RunCommand = (cmd: "systemctl" | "loginctl", args: string[]) => Promise<CommandResult>;

export const defaultRunCommand: RunCommand = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : "")) });
    });
  });

export interface LinuxServiceDeps {
  home: string;
  user: string;
  run: RunCommand;
}

async function systemctlUser(deps: LinuxServiceDeps, args: string[], what: string): Promise<CommandResult> {
  const r = await deps.run("systemctl", ["--user", ...args]);
  if (r.code !== 0) {
    throw new Error(`${what} failed: systemctl --user ${args.join(" ")}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
  }
  return r;
}

/**
 * Writes the unit and starts it now and at every boot of the user manager.
 * `lingers: false` means the user manager stops when the person logs out, so
 * on a server the waker would stop with their last ssh session.
 */
export async function installLinuxWaker(
  spec: import("./worker-service.js").ServiceSpec,
  deps: LinuxServiceDeps
): Promise<{ action: "installed" | "updated" | "unchanged"; unitPath: string; lingers: boolean | null }> {
  const unitPath = wakerUnitPath(deps.home);
  const unit = renderWakerUnit(spec);
  const before = fs.existsSync(unitPath) ? fs.readFileSync(unitPath, "utf8") : null;
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.mkdirSync(path.dirname(spec.logPath), { recursive: true, mode: 0o700 });
  if (before !== unit) fs.writeFileSync(unitPath, unit, { mode: 0o644 });
  await systemctlUser(deps, ["daemon-reload"], "Reloading the user units");
  await systemctlUser(deps, ["enable", "--now", WAKER_UNIT], "Starting the waker");
  // A changed unit only takes effect on a restart; enable --now leaves a running one as it is.
  if (before !== null && before !== unit) await systemctlUser(deps, ["restart", WAKER_UNIT], "Restarting the waker");
  const linger = await deps.run("loginctl", ["show-user", deps.user, "--property=Linger", "--value"]);
  const lingers = linger.code === 0 ? linger.stdout.trim() === "yes" : null;
  return { action: before === null ? "installed" : before === unit ? "unchanged" : "updated", unitPath, lingers };
}

/** The unit's state (`active`, `inactive`, `failed`…) and main pid, or null when no unit is installed. */
export async function linuxWakerStatus(deps: LinuxServiceDeps): Promise<{ state: string; pid: number | null } | null> {
  if (!fs.existsSync(wakerUnitPath(deps.home))) return null;
  const r = await deps.run("systemctl", ["--user", "show", WAKER_UNIT, "--property=ActiveState,MainPID"]);
  const props = Object.fromEntries(
    r.stdout
      .split("\n")
      .map((l) => l.split("="))
      .filter((kv) => kv.length === 2)
  );
  const pid = Number(props.MainPID);
  return { state: props.ActiveState || (r.code === 0 ? "unknown" : "unreadable"), pid: pid > 0 ? pid : null };
}

export async function uninstallLinuxWaker(deps: LinuxServiceDeps): Promise<boolean> {
  const unitPath = wakerUnitPath(deps.home);
  if (!fs.existsSync(unitPath)) return false;
  await systemctlUser(deps, ["disable", "--now", WAKER_UNIT], "Stopping the waker");
  fs.rmSync(unitPath);
  await systemctlUser(deps, ["daemon-reload"], "Reloading the user units");
  return true;
}

function linuxDeps(home: string): LinuxServiceDeps {
  return { home, user: os.userInfo().username, run: defaultRunCommand };
}

/** On a platform the waker cannot install itself on: the command to keep running instead. */
export function wakerNotSupportedMessage(platform: string, spec: Pick<import("./worker-service.js").ServiceSpec, "programArguments">): string {
  const cmd = spec.programArguments.map((a) => (/^[\w./:=@,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
  return (
    `\`synap waker install\` sets up a service on macOS (launchd) and Linux (systemd), and this computer runs ${platform}. ` +
    `Keep the waker running with this computer's service manager, restarting it whenever it exits:\n  ${cmd}`
  );
}

/** This computer on its pod, with its own key. THROWS when it is not enrolled. */
export async function computerOfThisPod(): Promise<{ podUrl: string; computerKey: string }> {
  const { resolveHubConfig } = await import("../lib/hub-client.js");
  const { ensureComputerEnrolled } = await import("../lib/device-connect.js");
  const cfg = await resolveHubConfig();
  // Never interactive: a waker under launchd has nobody to answer.
  const enrol = await ensureComputerEnrolled(cfg.podUrl, "run `synap waker` again", { interactive: false });
  if (!enrol.enrolled) throw new Error(enrol.message);
  return { podUrl: cfg.podUrl, computerKey: enrol.computerKey };
}

export async function wakerCommand(opts: { interval?: string; once?: boolean; protocols?: string }): Promise<void> {
  const { endedSessionIds, launchedSince, parseProtocols } = await import("./worker-state.js");
  const takes = parseProtocols(opts.protocols); // a typo stops here, not in every worker
  const intervalMs = parseWakerInterval(opts.interval, parseInterval);
  const { podUrl, computerKey } = await computerOfThisPod();
  const extra = opts.protocols ? ["--protocols", opts.protocols] : [];
  const { createDeviceReporter } = await import("../lib/device-manifest.js");
  const { describeInstall } = await import("../lib/synap-installs.js");
  const { cliBuild } = await import("../lib/cli-build.js");
  const device = createDeviceReporter({ reporter: "waker", log: (l) => console.error(`[synap-waker] device: ${l}`) });
  // THE host runner of this computer: the workers it starts, and any worker while it runs, run
  // none (`wakerRunsHostJobs`), so its lease never waits behind theirs.
  const host = await startWakerHostRunner(podUrl, computerKey, device);
  /** Why the automatic update waits, as last said (said again only when it changes). */
  let autoBusySaid: string | null = null;
  // The version this process runs, kept where `synap waker status` reads it (the installed files change under a running waker).
  const runningVersion = cliBuild().version;
  writeWakerRunningVersion(os.homedir(), runningVersion);
  const stop = new AbortController();
  const waker = createWaker({
    podUrl,
    computerKey,
    signal: stop.signal,
    startWorker: wakerWorkerStart(extra, !!host),
    runningVersion,
    installedVersion: () => describeInstall(process.argv[1] ?? "")?.version ?? null,
    // A worker that stopped with an error: the session hears why, from the agent itself (its own key, its own pod).
    tellRoom: (name, sessionId, line, idempotencyKey) => postAsAgent({ name, wakerPodUrl: podUrl, sessionId, line, idempotencyKey }),
    launched: (name, sinceMs) => launchedSince(name, sinceMs),
    // Its workers take the same --protocols: a session they refused wakes nothing. A session the pod refused
    // a GitHub pass: woken again once the refusal lapses, when its worker asks the pod again.
    refused: (name) => refusedSessionIds(name, takes),
    refusedMarks: (name) => refusedMarks(name),
    // The waker's memory survives its restart: a session it already woke the agent for is not new to the next process.
    loadWoken: () => loadWakerWoken(),
    saveWoken: (woken) => saveWakerWoken(woken),
    // A session whose run here ended and was said to: not re-woken while the pod's mark is the same (endedSessionIds);
    // on a long-poll pod the stamp never lapses, since the pod moves the mark for every wake it means.
    ended: (name, longPoll) => endedSessionIds(name, Date.now(), !longPoll),
    // The poll (each long-poll, or every 5-60 s) is the waker's timer: the report goes when due or when "Wakes agents" changed.
    onPoll: (list) => void device.report(podUrl, computerKey, { wakesAgents: list.wakesAgents, hostsServices: !!host }),
    // Too old for the pod, and its person switched "Update automatically" on: at most once an hour.
    autoUpdate: async () => {
      const { runAutoUpdate } = await import("./update.js");
      const say = (l: string) => console.log(`[synap-waker] ${new Date().toISOString()} ${l}`);
      await runAutoUpdate({
        home: os.homedir(),
        say,
        // Never while work runs here (the restart would stop it): asked again at the next refusal, said when it changes.
        busy: () => {
          const why = liveRunsLine(liveRunsOnThisComputer());
          if (why !== autoBusySaid) say(why ? `not updating on its own yet: ${why}` : "nothing runs here any more: the automatic update can go");
          autoBusySaid = why;
          return why;
        },
        update: async () => (await liveCliUpdate(say).update(async () => {})).code,
      });
    },
  });
  console.log(`[synap-waker] waking this computer's agents for ${podUrl} (the pod's long-poll; every ${intervalMs / 1000}s on a pod without it)`);
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => stop.abort());
  const hostLoop = host ? host(opts.once === true, stop.signal) : Promise.resolve();
  // The screen recorder's clips go with the host runner (the workers no longer start it here).
  const { startRecorderSenderOnMac } = await import("../lib/recorder/sender-loop.js");
  const stopSender = host && !opts.once ? startRecorderSenderOnMac((l) => console.log(`[synap-waker] ${l}`)) : () => {};
  try {
    await runWakerLoop({ waker, intervalMs, once: opts.once, signal: stop.signal });
    await hostLoop;
  } finally {
    stopSender();
  }
}

/**
 * Where a waker whose host runner is running writes `{pid, startedAt}`
 * (`~/.synap/waker/host.pid`), and removes it when the runner stops.
 */
export function wakerHostPidFile(home: string): string {
  return path.join(home, ".synap", "waker", "host.pid");
}

/**
 * Why a `synap worker` here must NOT run the host runner, or null when it may:
 * the waker is THE computer's one host runner (it alone adds agents). The host
 * lock is taken per pass, so a worker holding it through a 20 s long poll would
 * leave the waker's lease, and every `agent_add`, almost never a turn. A worker
 * defers only to a host runner that runs: the waker that started it (it says so
 * in its environment), or the waker process whose host runner wrote its pid and
 * start time (`wakerHostPidFile`), still alive and still that process (a pid
 * reused by another program is not: `sameProcess`). A worker asks again before
 * each host pass, so one that started before the waker stops hosting once the
 * waker's runner is up (`yieldTo`). A waker service file alone is not one: a service
 * that is installed but stopped, or whose host config is broken, runs nothing,
 * and the computer's host jobs would wait for nobody (finding 63908b7c).
 */
export function wakerRunsHostJobs(env: NodeJS.ProcessEnv, home: string): string | null {
  if (env[WAKER_HOSTS_ENV] === "1") return "the waker that started this worker runs this computer's host jobs";
  const held = liveHolder(wakerHostPidFile(home));
  return held ? `the waker (pid ${held.pid}) runs this computer's host jobs` : null;
}

/**
 * The options the waker's service was installed with, read back from its
 * service file (the launchd plist's ProgramArguments, the systemd unit's
 * ExecStart): what a refresh of the service (`synap init`, `synap update`)
 * carries forward, so it never drops the `--protocols` a person chose.
 * Empty when no service is installed here, or it was installed without them.
 * A service file that cannot be read, or whose `--protocols` is not one, is
 * `problem`, said by the caller, and the service is installed without them:
 * a refresh never writes a service that would stop at every start.
 */
export async function installedWakerOptions(
  home: string,
  platform: NodeJS.Platform
): Promise<{ options: { protocols?: string }; problem?: string }> {
  const file = wakerServiceFile(home, platform);
  if (!file) return { options: {} };
  let protocols: string | undefined;
  try {
    const args = (await wakerServiceArgs(home, platform)) ?? [];
    const at = args.indexOf("--protocols");
    const inline = args.find((a) => a.startsWith("--protocols="));
    protocols = at >= 0 ? args[at + 1] : inline?.slice("--protocols=".length);
    if (protocols === undefined) return { options: {} };
    const { parseProtocols } = await import("./worker-state.js");
    parseProtocols(protocols);
    return { options: { protocols } };
  } catch (err) {
    return { options: {}, problem: `options could not be read from its service file (${path.basename(file)}: ${(err as Error).message}); it is installed without --protocols` };
  }
}

/**
 * The program arguments of the waker's installed service (`<node> <synap> waker …`,
 * from the plist's ProgramArguments or the unit's ExecStart), or null when no
 * service is installed here. THROWS when its file cannot be read.
 */
export async function wakerServiceArgs(home: string, platform: NodeJS.Platform): Promise<string[] | null> {
  const file = wakerServiceFile(home, platform);
  if (!file) return null;
  const text = fs.readFileSync(file, "utf8");
  const { parsePlist } = await import("./worker-service.js");
  return platform === "darwin" ? parsePlist(text).programArguments : unitExecStart(text);
}

/**
 * The synap the waker's installed service runs (the argument before `waker`),
 * or null when no service is installed here or it names none. THROWS when its
 * file cannot be read: that is not "no service".
 */
export async function wakerServiceSynap(home: string, platform: NodeJS.Platform): Promise<string | null> {
  const args = await wakerServiceArgs(home, platform);
  const at = args?.indexOf("waker") ?? -1;
  return args && at >= 1 ? args[at - 1]! : null;
}

/** The `waker install` arguments that install the service with these options (what `synap update` runs). */
export function wakerInstallArgs(opts: { protocols?: string }): string[] {
  return ["waker", "install", ...(opts.protocols ? ["--protocols", opts.protocols] : [])];
}

/** The words of a unit's ExecStart, unquoted the way `systemdWord` quotes them. */
export function unitExecStart(unit: string): string[] {
  const line = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? "";
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) =>
    (m[1] ?? m[2]).replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$")
  );
}

/** The value of one `Environment=` name of a unit, unquoted the way `systemdWord` quotes it (no `$` there), or undefined. */
export function unitEnvironment(unit: string, name: string): string | undefined {
  for (const m of unit.matchAll(/^Environment=(?:"((?:[^"\\]|\\.)*)"|(\S+))\s*$/gm)) {
    const pair = (m[1] ?? m[2]!).replace(/\\(.)/g, "$1").replace(/%%/g, "%");
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return undefined;
}

/**
 * Where the waker looks for its agents' programs: the PATH its installed
 * service runs with, or, with no service here, the one an install from this
 * terminal would give it. THROWS when the service file cannot be read.
 */
export async function wakerSearchPath(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const file = wakerServiceFile(home, platform);
  if (file) {
    const text = fs.readFileSync(file, "utf8");
    const { parsePlist } = await import("./worker-service.js");
    const own = platform === "darwin" ? parsePlist(text).searchPath : unitEnvironment(text, "PATH");
    if (own) return own;
  }
  return buildWakerServiceSpec({}, { home, nodePath: process.execPath, synapPath: "", searchPath: env.PATH }).environment.PATH!;
}

/** The agents saved here for this pod, each with its program type (a client's key is saved under its type). */
async function agentsSavedFor(podUrl: string): Promise<import("../lib/agent-programs.js").SavedAgent[]> {
  const { getAgent } = await import("../lib/agents-config.js");
  const { getSurfaceAgentKey } = await import("../lib/pod.js");
  const norm = (u: string) => u.replace(/\/+$/, "");
  return [...savedAgentsById().values()].flatMap((name) => {
    const named = getAgent(name);
    if (named) return named.podUrl && norm(named.podUrl) !== norm(podUrl) ? [] : [{ name, type: named.agentType ?? null }];
    return getSurfaceAgentKey(name as import("../lib/pod.js").SurfaceName, podUrl) ? [{ name, type: name }] : [];
  });
}

/** The waker's service file when it is installed here (launchd plist, systemd unit), else null. */
export function wakerServiceFile(home: string, platform: NodeJS.Platform): string | null {
  const file =
    platform === "darwin"
      ? path.join(home, "Library", "LaunchAgents", `${WAKER_LABEL}.plist`)
      : platform === "linux"
        ? wakerUnitPath(home)
        : null;
  return file && fs.existsSync(file) ? file : null;
}

/**
 * The host runner beside the waker's poll, on the computer's key, the one
 * that adds agents (`addsAgents`) and updates synap (`cliUpdate`: the update
 * restarts the waker). Its failures are said, never the poll's:
 * a computer that does not install from the pod still wakes its agents.
 * Undefined when it cannot start (a broken host config).
 */
export async function startWakerHostRunner(
  podUrl: string,
  computerKey: string,
  device: Pick<import("../lib/device-manifest.js").DeviceReporter, "manifest">,
  say: (line: string) => void = (l) => console.log(`[synap-waker] ${new Date().toISOString()} host: ${l}`)
): Promise<((once: boolean, signal: AbortSignal) => Promise<void>) | undefined> {
  const { createHostRunner, runHostLoop } = await import("../lib/host/runner.js");
  let deps: import("../lib/host/lease.js").RunnerDeps;
  try {
    deps = createHostRunner({ podUrl, computerKey, log: say, device, addsAgents: true, cliUpdate: liveCliUpdate(say) });
  } catch (err) {
    say(`this computer's host jobs do not run: ${(err as Error).message}`);
    return undefined;
  }
  return async (once, signal) => {
    // While it runs, the workers on this computer defer to it (`wakerRunsHostJobs`). A later waker takes the
    // file over (the one that writes last holds it); each removes it only while it still names itself.
    const held = takeProcessFile(wakerHostPidFile(os.homedir()));
    if ("heldBy" in held) say(`another waker (pid ${held.heldBy.pid}) already runs this computer's host jobs; this one runs them too`);
    const release = "release" in held ? held.release : () => {};
    try {
      await runHostLoop(deps, { idleMs: 30_000, errorWaitMs: 60_000, once, signal }).catch((err: Error) => say(err.message));
    } finally {
      release();
    }
  };
}

/**
 * How the waker updates synap: the one update path (`runUpdate`, `synap
 * update`), its lines in the waker's log. Pod admin's "Update now" (`cli_update`)
 * and the automatic update both run it.
 */
/** The agents saved on this computer: the only ones whose runs an update waits for. */
function savedAgentNames(): string[] {
  return [...new Set([...listAgents().map((a) => a.name), ...savedAgentsById().values()])];
}

/** What runs on this computer, as one line, or null when nothing does (and every agent's state could be read). */
export function liveRunsLine(live: { runs: string[]; unreadable: string[] }): string | null {
  const parts = [
    ...(live.runs.length ? [`work is running (${live.runs.join(", ")})`] : []),
    ...live.unreadable.map((a) => `the state of agent ${a} cannot be read (~/.synap/worker/${a}/state.json), so whether it works cannot be told`),
  ];
  return parts.length ? parts.join("; ") : null;
}

export function liveCliUpdate(
  say: (line: string) => void,
  o: {
    /** The runs working on this computer now (`liveRunsHere` over the saved agents). */
    liveRuns?: () => { runs: string[]; unreadable: string[] };
    sleep?: (ms: number) => Promise<void>;
    /**
     * The update itself (default: `runUpdateLocked` on the live doors). It plans first and calls
     * `beforeInstall` only when the plan is to install: the wait for running work happens there.
     */
    update?: (
      onInstalled: (version: string | null) => Promise<void>,
      warn: (line: string) => void,
      onCurrent?: (version: string | null, line: string) => Promise<void>,
      beforeInstall?: () => Promise<boolean>
    ) => Promise<number>;
  } = {}
): import("../lib/host/cli-update.js").CliUpdateContext {
  return {
    update: async (onInstalled, run = {}) => {
      const warnings: string[] = [];
      const warn = (l: string) => {
        warnings.push(l);
        say(l);
      };
      // The restart stops every run on this computer: once the plan is to install, the update waits for them to end
      // (lead decision, plan d8d386c6 §2), looking every 30 s (and whether it was asked to stop), at most 30 min.
      // Nothing newer: answered at once, however busy the computer is.
      const liveRuns = o.liveRuns ?? liveRunsOnThisComputer;
      // A stop ends the wait at once, not at the next look.
      const sleep =
        o.sleep ??
        ((ms: number) =>
          new Promise<void>((r) => {
            const t = setTimeout(r, ms);
            run.signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
          }));
      const waitForRuns = async (): Promise<boolean> => {
        for (let waited = 0; ; waited += UPDATE_WAIT_POLL_MS) {
          if (run.signal?.aborted) return false;
          const live = liveRuns();
          const why = liveRunsLine(live);
          if (!why) return true;
          if (waited >= UPDATE_WAIT_MAX_MS) {
            warn(
              live.runs.length
                ? "Not updated: work was still running on this computer after 30 minutes. Try again once it has finished."
                : `Not updated: ${why}.`
            );
            return false;
          }
          if (waited === 0) say(`waiting before updating: ${why}`);
          await sleep(UPDATE_WAIT_POLL_MS);
        }
      };
      const update =
        o.update ??
        (async (
          installed: (version: string | null) => Promise<void>,
          w: (line: string) => void,
          current?: (version: string | null, line: string) => Promise<void>,
          before?: () => Promise<boolean>
        ) => {
          const { liveUpdateDeps, runUpdateLocked } = await import("./update.js");
          return runUpdateLocked({
            ...(await liveUpdateDeps()),
            say,
            warn: w,
            onInstalled: installed,
            ...(current ? { onCurrent: current } : {}),
            ...(before ? { beforeInstall: before } : {}),
          });
        });
      return { code: await update(onInstalled, warn, run.onCurrent, waitForRuns), warnings };
    },
  };
}

/** `liveRunsHere` over the agents saved on this computer. */
function liveRunsOnThisComputer(): { runs: string[]; unreadable: string[] } {
  return liveRunsHere(savedAgentNames());
}

/** How long an update waits for the work running on this computer to end, and how often it looks. */
export const UPDATE_WAIT_MAX_MS = 30 * 60_000;
export const UPDATE_WAIT_POLL_MS = 30_000;

/** What installing the waker's service needs (`liveWakerInstallDeps`; fakes in tests). */
export interface WakerInstallDeps {
  service: import("./worker-service.js").ServiceDeps;
  /** The synap the service runs (`process.argv[1]`). */
  synapPath: string;
  nodePath: string;
  searchPath?: string;
  /** This computer on its pod: THROWS when it is not enrolled. */
  computer: () => Promise<{ podUrl: string; computerKey: string }>;
  fetchImpl?: typeof fetch;
  /** systemd's runner on Linux (default the real `systemctl` / `loginctl`). */
  run?: RunCommand;
  user?: string;
  /** The waker can start this agent here (default: saved on this computer with an agent id); a worker service of one it cannot is kept. */
  startable?: (agent: string) => boolean;
  /** Opens pod admin when "Wakes agents" is off (default the browser). */
  open?: (url: string) => void;
  say?: (line: string) => void;
}

export function liveWakerInstallDeps(ws: typeof import("./worker-service.js")): WakerInstallDeps {
  return {
    service: ws.liveDeps(),
    synapPath: path.resolve(process.argv[1] ?? ""),
    nodePath: process.execPath,
    searchPath: process.env.PATH,
    computer: computerOfThisPod,
  };
}

/**
 * Install (or refresh) the waker's service and say what the pod's "Wakes
 * agents" switch is. THROWS on what stops it (not enrolled, the pod refuses,
 * a platform with no service manager it knows). The caller checks the synap
 * entry first (`checkSynapEntry`).
 */
export async function installWaker(opts: { protocols?: string }, d: WakerInstallDeps): Promise<void> {
  const ws = await import("./worker-service.js");
  const say = d.say ?? ((l: string) => console.log(l));
  const home = d.service.home;
  const spec = buildWakerServiceSpec(opts, { home, nodePath: d.nodePath, synapPath: d.synapPath, searchPath: d.searchPath });
  // The pod must know this computer before anything is installed: a waker that cannot poll would restart every 30 s.
  const { podUrl, computerKey } = await d.computer();
  const list = await fetchWakeList(podUrl, computerKey, d.fetchImpl);
  if (d.service.platform === "darwin") {
    const r = await ws.installService(spec, d.service);
    const verb = r.action === "unchanged" ? "already runs" : "now runs";
    say(`The waker ${verb} as a login service on this Mac (${r.label}). Log: ${ws.tildify(r.logPath, home)}`);
  } else if (d.service.platform === "linux") {
    const user = d.user ?? os.userInfo().username;
    const r = await installLinuxWaker(spec, { home, user, run: d.run ?? defaultRunCommand });
    const verb = r.action === "unchanged" ? "already runs" : "now runs";
    say(`The waker ${verb} as a systemd user service on this computer (${WAKER_UNIT}). Log: ${ws.tildify(spec.logPath, home)}`);
    if (r.lingers === false) {
      say(`It stops when you log out of this computer. To keep it running on a server, run once:\n  sudo loginctl enable-linger ${user}`);
    }
  } else {
    throw new Error(wakerNotSupportedMessage(d.service.platform, spec));
  }
  // One install (dogfood 13 Dec 2026): the service runs the synap that ran this; another install is named,
  // with the one command that removes it.
  const { describeInstall, findSynapInstalls, installsNotice, synapOnPath } = await import("../lib/synap-installs.js");
  const notice = installsNotice(describeInstall(d.synapPath), findSynapInstalls(d.searchPath, [d.synapPath]), synapOnPath(d.searchPath));
  if (notice) say(notice);
  // The waker is the only path that starts this computer's agents (decision 99fec634): a per-agent
  // worker service left beside it is retired, one line each (finding ac021115).
  // Only while the waker starts agents: with "Wakes agents" off, a retired service would leave its agent with nothing to start it.
  const retired = await ws.retireWorkerServices({
    service: d.service,
    ...(d.run ? { run: d.run } : {}),
    ...(d.startable ? { startable: d.startable } : {}),
    ...(list.wakesAgents ? {} : { hold: `"Wakes agents" is off for ${list.computer.name ?? "this computer"}, so the waker starts nothing yet` }),
  });
  for (const r of retired) say(r.line);
  if (list.wakesAgents) {
    say(`"Wakes agents" is on for ${list.computer.name ?? "this computer"}: its agents start when work is handed to them.`);
    return;
  }
  // The switch is the person's, signed in with a proof of presence: never a key's.
  const { needsYouInPodAdmin } = await import("../lib/presence-refusal.js");
  needsYouInPodAdmin({
    podUrl,
    page: `/computers/${list.computer.id}`,
    what: `turn on "Wakes agents" for ${list.computer.name ?? "this computer"}`,
    ...(d.open ? { open: d.open } : {}),
  });
}

export async function wakerInstallCommand(opts: { protocols?: string }): Promise<void> {
  const ws = await import("./worker-service.js");
  const { parseProtocols } = await import("./worker-state.js");
  if (opts.protocols !== undefined) parseProtocols(opts.protocols);
  const d = liveWakerInstallDeps(ws);
  const entryProblem = ws.checkSynapEntry(d.synapPath, "synap waker install");
  if (entryProblem) throw new Error(entryProblem);
  await installWaker(opts, d);
}

/**
 * `synap init`'s last step (founder decision 6d3306dd: one install command,
 * then everything from pod admin): the waker's service, so this computer
 * wakes its agents and takes the agents a person adds in pod admin. From
 * npx's cache or from source it says the one global install instead (the
 * words `synap waker install` says); a failure is said, never init's.
 */
export async function installWakerAfterInit(d: WakerInstallDeps): Promise<"installed" | "not-installed" | "failed"> {
  const ws = await import("./worker-service.js");
  const say = d.say ?? ((l: string) => console.log(l));
  const entryProblem = ws.checkSynapEntry(d.synapPath, "synap waker install");
  if (entryProblem) {
    say(`The waker was not installed. ${entryProblem}`);
    return "not-installed";
  }
  try {
    // A refresh keeps what the installed service was set up with (its --protocols).
    const installed = await installedWakerOptions(d.service.home, d.service.platform);
    if (installed.problem) say(`The waker's ${installed.problem}.`);
    await installWaker(installed.options, d);
    return "installed";
  } catch (err) {
    say(`The waker was not installed: ${(err as Error).message}. Try again with \`synap waker install\`.`);
    return "failed";
  }
}

/**
 * `synap update`'s last step: the waker's service restarts on the new version.
 * `none`: no waker service is installed here; `stopped`: installed on a Mac
 * but not loaded (a `synap waker install` starts it); `unsupported`: a
 * platform the waker installs no service on. THROWS when the restart fails.
 */
export async function restartWakerService(d: {
  service: import("./worker-service.js").ServiceDeps;
  run?: RunCommand;
}): Promise<"restarted" | "none" | "stopped" | "unsupported"> {
  const ws = await import("./worker-service.js");
  const home = d.service.home;
  if (d.service.platform === "darwin") {
    if (!fs.existsSync(ws.plistPathFor(home, WAKER_LABEL))) return "none";
    if (!(await ws.printService(d.service, WAKER_LABEL))) return "stopped";
    // -k: kill the running one first, so the new version starts now.
    const r = await ws.restartService(d.service, WAKER_LABEL);
    if (r.code !== 0) throw new Error(`launchctl kickstart -k gui/${d.service.uid}/${WAKER_LABEL}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
    return "restarted";
  }
  if (d.service.platform === "linux") {
    if (!fs.existsSync(wakerUnitPath(home))) return "none";
    await systemctlUser({ home, user: os.userInfo().username, run: d.run ?? defaultRunCommand }, ["restart", WAKER_UNIT], "Restarting the waker");
    return "restarted";
  }
  return "unsupported";
}

/** Where a running waker writes the synap version it runs (`~/.synap/waker/version`). */
export function wakerRunningVersionFile(home: string): string {
  return path.join(home, ".synap", "waker", "version");
}

/** Keeps the running version for `synap waker status`. A failure is said, never the waker's. */
function writeWakerRunningVersion(home: string, version: string): void {
  try {
    fs.mkdirSync(path.dirname(wakerRunningVersionFile(home)), { recursive: true });
    fs.writeFileSync(wakerRunningVersionFile(home), `${version}\n`);
  } catch (err) {
    console.error(`[synap-waker] the running version could not be kept (${(err as Error).message}); \`synap waker status\` cannot tell a stale waker`);
  }
}

/** The version the running waker wrote, or null (none written: a waker from before this, or not started). */
export function readWakerRunningVersion(home: string): string | null {
  try {
    return fs.readFileSync(wakerRunningVersionFile(home), "utf8").trim() || null;
  // empty-ok: no file is "unknown", said as such by the caller
  } catch {
    return null;
  }
}

/**
 * `synap waker restart`: the service restarts on the synap installed now. Work the waker started is waited for
 * (looking every {@link UPDATE_WAIT_POLL_MS}, at most {@link UPDATE_WAIT_MAX_MS}); `now` restarts anyway.
 * Returns the process exit code; 1 when nothing was restarted.
 */
export async function restartWakerCommandCore(
  o: { now?: boolean },
  d: {
    service: import("./worker-service.js").ServiceDeps;
    run?: RunCommand;
    /** Why the restart would stop work, or null. */
    busy: () => string | null;
    sleep?: (ms: number) => Promise<void>;
    say?: (line: string) => void;
  }
): Promise<number> {
  const say = d.say ?? ((l: string) => console.log(l));
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (!wakerServiceFile(d.service.home, d.service.platform)) {
    say(
      d.service.platform === "darwin" || d.service.platform === "linux"
        ? "No waker service is installed on this computer, so there is nothing to restart. To install it: synap waker install"
        : `This computer runs ${d.service.platform}: synap installs no waker service here. Restart the waker you keep running yourself.`
    );
    return 1;
  }
  if (!o.now) {
    for (let waited = 0; ; waited += UPDATE_WAIT_POLL_MS) {
      const why = d.busy();
      if (!why) break;
      if (waited >= UPDATE_WAIT_MAX_MS) {
        say(`Not restarted: ${why}, still after ${UPDATE_WAIT_MAX_MS / 60_000} minutes. Run \`synap waker restart --now\` to restart anyway.`);
        return 1;
      }
      if (waited === 0) say(`waiting for the work to end before restarting (up to ${UPDATE_WAIT_MAX_MS / 60_000} min; \`--now\` restarts anyway): ${why}`);
      await sleep(UPDATE_WAIT_POLL_MS);
    }
  }
  const r = await restartWakerService({ service: d.service, ...(d.run ? { run: d.run } : {}) });
  if (r === "restarted") say("The waker restarted on the installed synap.");
  else if (r === "stopped") say("The waker's service is installed but stopped: `synap waker install` starts it.");
  return r === "restarted" ? 0 : 1;
}

export async function wakerRestartCommand(opts: { now?: boolean }): Promise<void> {
  const ws = await import("./worker-service.js");
  const code = await restartWakerCommandCore(opts, {
    service: ws.liveDeps(),
    busy: () => liveRunsLine(liveRunsOnThisComputer()),
  });
  if (code !== 0) process.exitCode = code;
}

export async function wakerStatusCommand(opts: { json?: boolean }): Promise<void> {
  const ws = await import("./worker-service.js");
  const deps = ws.liveDeps();
  const state =
    deps.platform === "darwin"
      ? await ws.printService(deps, WAKER_LABEL)
      : deps.platform === "linux"
        ? await linuxWakerStatus(linuxDeps(deps.home))
        : null;
  const serviceName = deps.platform === "linux" ? WAKER_UNIT : WAKER_LABEL;
  let pod: { wakesAgents: boolean; agents: number; computer: string | null } | { error: string };
  // Each agent saved here and whether its program is found; the reason when it could not be looked at.
  let programs: import("../lib/agent-programs.js").AgentProgram[] | { error: string };
  try {
    const { podUrl, computerKey } = await computerOfThisPod();
    const list = await fetchWakeList(podUrl, computerKey);
    pod = { wakesAgents: list.wakesAgents, agents: list.agents.length, computer: list.computer.name };
    try {
      const { agentPrograms } = await import("../lib/agent-programs.js");
      const { fetchAgentTemplateList } = await import("../lib/host/agent-add.js");
      const templates = await fetchAgentTemplateList({ podUrl, computerKey, fetchImpl: fetch });
      programs = agentPrograms(await agentsSavedFor(podUrl), templates, await wakerSearchPath(deps.home, deps.platform));
    } catch (err) {
      programs = { error: (err as Error).message };
    }
  } catch (err) {
    pod = { error: (err as Error).message };
    programs = pod;
  }
  // The running waker wrote its version at start; the installed one is read from the service's own synap, now.
  const runningVersion = state ? readWakerRunningVersion(deps.home) : null;
  let installedVersion: string | null = null;
  try {
    const entry = await wakerServiceSynap(deps.home, deps.platform);
    const { describeInstall, synapOnPath } = await import("../lib/synap-installs.js");
    installedVersion = (entry ? describeInstall(entry) : synapOnPath(process.env.PATH))?.version ?? null;
  // empty-ok: an installed version that cannot be read leaves the staleness unknown, said below
  } catch {
  }
  const stale = runningVersion ? staleWakerLine(runningVersion, installedVersion) : null;
  const out = { service: state ? { state: state.state ?? "loaded", pid: state.pid ?? null } : null, runningVersion, installedVersion, stale: stale !== null, pod, programs };
  if (opts.json) return void console.log(JSON.stringify(out, null, 2));
  console.log(state ? `Service: ${serviceName} ${state.state ?? "loaded"}${state.pid ? ` (pid ${state.pid})` : ""}` : "Service: not installed (`synap waker install`)");
  if (stale) console.log(`Version: ${stale}`);
  else if (state) console.log(runningVersion ? `Version: ${runningVersion}` : "Version: not known (this waker predates the check; `synap waker restart` once)");
  console.log(
    "error" in pod
      ? `Pod: could not be read: ${pod.error}`
      : `Pod: "Wakes agents" ${pod.wakesAgents ? "on" : "off"} for ${pod.computer ?? "this computer"}; ${pod.agents} agent(s) to wake now`
  );
  if (!("error" in programs)) for (const p of programs) console.log(`Agent ${p.agent}: ${p.line}`);
  else if (!("error" in pod)) console.log(`Agents: their programs could not be checked: ${programs.error}`);
}

export async function wakerUninstallCommand(): Promise<void> {
  const ws = await import("./worker-service.js");
  const deps = ws.liveDeps();
  if (deps.platform === "linux") {
    const removed = await uninstallLinuxWaker(linuxDeps(deps.home));
    console.log(removed ? `The waker no longer runs on this computer (${WAKER_UNIT} removed).` : "No waker service was installed on this computer.");
    return;
  }
  const removed = await ws.uninstallByLabel(deps, WAKER_LABEL);
  console.log(removed ? `The waker no longer runs on this Mac (${WAKER_LABEL} removed).` : "No waker service was installed on this Mac.");
}
