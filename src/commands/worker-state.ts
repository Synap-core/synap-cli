/**
 * A worker's memory on this computer, `~/.synap/worker/<agent>/state.json`:
 * the runs it launched (`RunRecord`) and the sessions it refused because it
 * does not take their protocol (`RefusedRecord`, read by the waker too through
 * `refusedSessionIds`). It never holds a token.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeSecretFile } from "../lib/atomic-file.js";
import { sameProcess } from "../lib/process-group.js";
import type { PendingSettle } from "./worker-run-report.js";
import { ENDED_REWAKE_MS, REFUSED_MAX_MS, REWAKE_MS } from "./worker-timeouts.js";

/**
 * `code`: a git worktree, a `devbox/<id>` branch, a draft PR, room `QUESTION:`s.
 * `work-folder`: a folder per session, no git, outputs filed to the pod, asks
 * through the session's human-owned slots.
 */
export type WorkerProtocol = "code" | "work-folder";

export const WORKER_PROTOCOLS: readonly WorkerProtocol[] = ["code", "work-folder"];

/**
 * `--protocols`: the protocols a worker takes. Absent = every protocol. An
 * unknown or empty list THROWS: a typo must never quietly widen (or empty)
 * what a computer runs.
 */
export function parseProtocols(list: string | undefined): ReadonlySet<WorkerProtocol> {
  if (list === undefined) return new Set(WORKER_PROTOCOLS);
  const names = list
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const bad = names.filter((n) => !(WORKER_PROTOCOLS as readonly string[]).includes(n));
  if (bad.length || !names.length) {
    throw new Error(`--protocols takes ${WORKER_PROTOCOLS.join(", ")} (comma-separated); got "${list}"`);
  }
  return new Set(names as WorkerProtocol[]);
}

/**
 * `limited`: cut off by a usage limit, waiting to be resumed on another account.
 * `superseded`: another run took its session over (the poll named it in
 * `X-Synap-Fenced`): stopped, its conversation never resumed; a fresh run
 * starts here only when the session is handed back and a claim goes through
 * (`tick`, step 2b); a room message is the replacing run's.
 */
export type RunStatus = "running" | "done" | "failed" | "limited" | "superseded";

export interface RunRecord {
  sessionId: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  pid?: number;
  /** The conversation a follow-up resumes: a Claude run's, or that of a program whose template can resume (`program` names it). */
  claudeSessionId?: string;
  exitCode?: number | null;
  /** The signal that stopped the latest launch's process, when one did (its exit code is then null). */
  exitSignal?: string;
  result?: string;
  /** How many times a room follow-up resumed this Claude conversation. */
  resumes?: number;
  /** How many times a run that failed before Claude started was relaunched. */
  launchRetries?: number;
  /** The accounts-file id the latest launch ran on — an id, never a token. */
  accountId?: string;
  /** `print` = `claude -p` (default); `bg` = `claude --bg`, a design run. */
  mode?: "print" | "bg";
  /** The short id `claude --bg` printed (what `claude agents|stop` take). */
  bgId?: string;
  /** When the latest launch (first or resumed) started. */
  launchedAt?: string;
  /** How many times a run cut off by a usage limit was resumed on another account. */
  limitResumes?: number;
  /** A background run first seen blocked (needs input) at this time. */
  blockedSince?: string;
  /** Which protocol the run was launched with (absent: a run from before protocols = code). */
  protocol?: WorkerProtocol;
  /** A work-folder run's folder: its cwd, which every resume reuses (Claude finds a conversation by its cwd). */
  workDir?: string;
  /** A code run's own folder for its worktrees: its cwd, which every resume reuses. */
  treeDir?: string;
  /** Worktrees a finished run left because they hold unpushed or uncommitted work. */
  keptTrees?: string[];
  /** The latest launch's process identity (`X-Synap-Process`), what its runner row is keyed by. */
  process?: string;
  /**
   * The latest launch's program engine (its template slug, `codex`), which names its conversation
   * (`codex:<id>`, `programConversation`); absent for a Claude run (`claude-code:<id>`).
   */
  program?: string;
  /** The worker process that launched it (pid and start, ms): another worker leaves it alone while that one lives. */
  worker?: { pid: number; startedAt: number };
  /** The model the run's Claude Code said it runs (its stream's `init`), reported as `X-Synap-Model`. */
  model?: string;
  /** The quiet period (its `quietSince`, "" when the pod gave none) this run was last resumed for. */
  resumedQuietSince?: string;
  /**
   * When the pod granted the latest launch its session (its run claim's `claimedAt`, the pod's clock), or
   * the launch less 5 s when the pod said none: a hand-back is a `handedAt` after it.
   */
  claimedAt?: string;
  /** When the worker's poll said another run replaced this one (`X-Synap-Fenced`), on the pod's clock (the reply's Date). */
  supersededAt?: string;
  /**
   * A superseded run: the hand-back last used up by a claim another run held (its `handedAt`, else this
   * computer's time); a hand-back must be newer. A done or failed run: the re-hand last used up by a fresh run
   * that could not start (`reHanded`).
   */
  signalSince?: string;
  /**
   * A superseded run whose session the very reply that replaced it no longer listed for this agent (an older
   * pod, with no `handedAt`): listed again later, it is a hand-back.
   */
  leftAt?: string;
  /** A superseded run: its room was told once why it does not start again here. */
  supersededSaid?: boolean;
  /**
   * The run ended here a while ago and the session is still handed with nothing new in its room: its room
   * was told once (`saidAt`), and `checkedAt` is the latest look that found nothing new. The waker does not
   * re-wake the agent for it within ENDED_REWAKE_MS of `checkedAt` while the session's mark is the same
   * (`mark`, {@link wakeMark}: its `resume` flag, `handedAt` and `signalAt` as that look saw them;
   * `endedSessionIds`). Cleared by the next launch. A stamp from before `mark` carries `resume` only.
   * `transient`: a fresh run is due but waits (no Claude account with room): the stamp lapses on every pod.
   */
  endedSaid?: { saidAt: string; checkedAt: string; resume?: true; mark?: string; transient?: true; silent?: true };
  /** The latest launch's end, not yet recorded on the pod (`settle`): retried each tick until it lands. */
  unsettled?: PendingSettle;
  /** When the latest end was recorded on the pod. */
  settledAt?: string;
}

/**
 * A handed session this worker does not take (`--protocols`), or a code
 * session whose run the pod refused a GitHub pass (`why: "github"`): not read
 * or launched again while it stands.
 */
export interface RefusedRecord {
  protocol: WorkerProtocol;
  /** Absent: refused by protocol. `github`: code work the pod refused a GitHub pass (never the person's login). */
  why?: "github";
  /** When it was refused; it stands for {@link refusalHoldMs} from then (`refusalStands`). */
  at: string;
  /** `github`: the refusal's code (the Control Plane's `cpCode` when it names one); a changed code restarts the back-off. */
  code?: string;
  /** `github`: refusals of the same code in a row (1 when absent): the hold doubles per one, see {@link refusalHoldMs}. */
  tries?: number;
  /** `github`: the pod's {@link wakeMark} of the session when refused; a moved mark ends the hold at once. */
  mark?: string;
}

/**
 * How long a refusal stands: REWAKE_MS, doubled per consecutive refusal of the same code
 * (15 min, 30, 60, 120, then {@link REFUSED_MAX_MS}).
 */
export function refusalHoldMs(r: Pick<RefusedRecord, "tries">): number {
  const tries = Math.max(1, Math.floor(r.tries ?? 1));
  return Math.min(REWAKE_MS * 2 ** Math.min(tries - 1, 20), REFUSED_MAX_MS);
}

/**
 * A refusal stands for {@link refusalHoldMs} (REWAKE_MS, the waker's re-wake period, doubled per
 * consecutive refusal of the same code) from when it was said, and ends at once when the pod's
 * mark of the session (`mark`, as the caller sees it now) is not the one it was refused under; then the session is read again, since its protocol may have changed (a
 * playbook attached later), and refused again, re-stamped, if it is still not
 * this worker's. An unreadable time does not stand.
 */
export function refusalStands(r: Pick<RefusedRecord, "at" | "tries" | "mark"> | undefined, now: number, mark?: string): boolean {
  if (!r) return false;
  if (r.mark !== undefined && mark !== undefined && r.mark !== mark) return false;
  const at = Date.parse(r.at);
  return Number.isFinite(at) && now - at < refusalHoldMs(r);
}

export interface WorkerState {
  runs: Record<string, RunRecord>;
  /**
   * Sessions refused by protocol, kept across processes: a `--once` worker the
   * waker starts every 15 min must not read and refuse them again while the
   * refusal stands (`refusalStands`). Dropped when the session is no longer
   * handed, or when a worker that takes its protocol starts.
   */
  refused?: Record<string, RefusedRecord>;
  /**
   * Sessions whose fresh launch waited one tick for a handed role the pod
   * could not read (session id → role slug), kept across processes: a
   * `--once` worker's next tick is the next wake. The next launch with the
   * same role still unread runs without it. Dropped once the run starts, or
   * when the session is no longer handed.
   */
  roleDeferred?: Record<string, string>;
  /**
   * Code sessions whose GitHub pass failed for a passing reason, by session: not claimed again before
   * `until` (`PASS_RETRY_MS`, doubled per failure in a row: `tries`). Dropped once a pass is given.
   */
  passRetry?: Record<string, { until: string; tries: number }>;
}

// ─── state ────────────────────────────────────────────────────────────────────

export function stateDir(agent: string): string {
  return path.join(os.homedir(), ".synap", "worker", agent);
}

/**
 * Where the ONE worker of `agent` running on this computer writes itself
 * (`takeProcessFile`): its state file is rewritten whole from that worker's
 * memory, so a second worker of the agent (a service, and a `--once` the waker
 * started) would bring finished runs back as running, lose records and launch
 * a session twice.
 */
export function workerPidFile(agent: string): string {
  return path.join(stateDir(agent), "worker.pid");
}

/**
 * Runs recorded by the `feat/worker-non-code-sessions` build (the CRM worker,
 * Oct 2026) carry `protocol: "task"`: a playbook run over pod data, worked in
 * the worker's own `--cwd` with no folder of its own. That is the work-folder
 * protocol now. A follow-up resumes it as one, in the folder it ran in (Claude
 * finds a conversation by its cwd), never as a code run.
 */
export function upgradeLegacyRuns(state: WorkerState, cwd: string): number {
  let n = 0;
  for (const r of Object.values(state.runs)) {
    if ((r.protocol as string | undefined) !== "task") continue;
    r.protocol = "work-folder";
    r.workDir ??= cwd;
    n++;
  }
  return n;
}

export function loadState(agent: string): WorkerState {
  const file = path.join(stateDir(agent), "state.json");
  if (!fs.existsSync(file)) return { runs: {} };
  return JSON.parse(fs.readFileSync(file, "utf8")) as WorkerState;
}

/**
 * The sessions `agent`'s worker refused whose refusal still stands and that a
 * worker taking `takes` would refuse again: by protocol, or because the pod
 * refused its code run a GitHub pass (which stands until it lapses: only the
 * pod can say whether the person lifted it). What the waker skips; an expired
 * one is wakeable (its worker then asks the pod again). THROWS when the state
 * file cannot be read: that is not "nothing refused".
 */
export function refusedSessionIds(agent: string, takes: ReadonlySet<WorkerProtocol>, now: number = Date.now()): Set<string> {
  const refused = loadState(agent).refused ?? {};
  const wouldRefuse = (r: RefusedRecord) => r.why === "github" || !takes.has(r.protocol);
  return new Set(Object.keys(refused).filter((id) => wouldRefuse(refused[id]) && refusalStands(refused[id], now)));
}

/**
 * The pod's mark ({@link wakeMark}) each GitHub refusal that stands was made under: session id → mark. The waker
 * wakes the agent for such a session at once when the pod's mark is no longer that one, whatever the back-off.
 */
export function refusedMarks(agent: string, now: number = Date.now()): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, r] of Object.entries(loadState(agent).refused ?? {})) {
    if (r.why === "github" && r.mark !== undefined && refusalStands(r, now)) out.set(id, r.mark);
  }
  return out;
}

/**
 * What the pod says about a handed session that calls for a look, as ONE
 * string the worker and the waker compare: whether it is a `resume` item, when
 * the agent was last put on it (`handedAt`) and when the newest input for the
 * agent reached it (`signalAt`: an answer, the person's words in its room, a
 * hand-off post, a decided proposal; backend `session-signal-at.ts`). The
 * worker stamps it on an ended run it looked at (`endedSaid.mark`); the waker
 * wakes the agent again once the pod's mark differs (finding f426e7ef: an
 * answer never restarted a finished program agent). Fields an older pod does
 * not send read as empty.
 */
export function wakeMark(s: { resume?: boolean; handedAt?: string | null; signalAt?: string | null }): string {
  return `${s.resume === true ? "resume" : "open"}|${s.handedAt ?? ""}|${s.signalAt ?? ""}`;
}

/**
 * The handed sessions whose run here ended and was said to have ended
 * (`endedSaid`), looked at less than {@link ENDED_REWAKE_MS} ago: session id →
 * its {@link wakeMark} at that look (a stamp from before marks: its `resume`
 * flag alone). The waker does not wake the agent for one while the pod's mark
 * is the same. `lapses` false (a pod with the long-poll, which moves the mark
 * for every wake it means): a stamp stands until the mark moves, however old,
 * except a `transient` one, which lapses on every pod. THROWS when the state
 * file cannot be read.
 */
export function endedSessionIds(agent: string, now: number = Date.now(), lapses = true): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of Object.values(loadState(agent).runs ?? {})) {
    if ((r.status !== "done" && r.status !== "failed") || !r.endedSaid) continue;
    const at = Date.parse(r.endedSaid.checkedAt);
    if (Number.isFinite(at) && ((!lapses && !r.endedSaid.transient) || now - at < ENDED_REWAKE_MS)) {
      out.set(r.sessionId, r.endedSaid.mark ?? wakeMark({ resume: r.endedSaid.resume === true }));
    }
  }
  return out;
}

/**
 * The sessions whose run (first launch or a resume) started at or after
 * `sinceMs`: what a worker started then got as far as launching. THROWS when
 * the state file cannot be read (not "nothing launched").
 */
export function launchedSince(agent: string, sinceMs: number): Set<string> {
  const out = new Set<string>();
  for (const r of Object.values(loadState(agent).runs ?? {})) {
    const at = Date.parse(r.launchedAt ?? r.startedAt);
    if (Number.isFinite(at) && at >= sinceMs) out.add(r.sessionId);
  }
  return out;
}

/**
 * The runs working on this computer now, across the workers of the agents
 * still saved here (`agents`; a folder left by a removed agent is not read):
 * a run recorded `running` whose worker is still that live process, or (a
 * record from before workers were recorded) whose own process is still the one
 * it launched; both by `sameProcess`, so a reused pid is never taken for it.
 * What restarting synap's services would stop, so an update waits for it to be
 * empty. A state file that cannot be read is named in `unreadable`: not "no work".
 */
export function liveRunsHere(
  agents: Iterable<string>,
  home: string = os.homedir()
): { runs: string[]; unreadable: string[] } {
  const root = path.join(home, ".synap", "worker");
  const out = { runs: [] as string[], unreadable: [] as string[] };
  for (const agent of agents) {
    const file = path.join(root, agent, "state.json");
    if (!fs.existsSync(file)) continue;
    let state: WorkerState;
    try {
      state = JSON.parse(fs.readFileSync(file, "utf8")) as WorkerState;
    } catch {
      out.unreadable.push(agent);
      continue;
    }
    for (const r of Object.values(state.runs ?? {})) {
      if (r.status !== "running") continue;
      const live = r.worker
        ? sameProcess(r.worker.pid, r.worker.startedAt)
        : sameProcess(r.pid, Date.parse(r.launchedAt ?? r.startedAt));
      if (live) out.runs.push(`${agent}/${r.sessionId}`);
    }
  }
  return out;
}

export function saveState(agent: string, state: WorkerState): void {
  const dir = stateDir(agent);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, "state.json.tmp");
  writeSecretFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, "state.json"));
}

// ─── the waker's memory ───────────────────────────────────────────────────────

/** What the waker remembers of the agents it woke, per agent user id (see `WokenRecord` in waker.ts). */
export type WakerWoken = Record<string, { sessions: string[]; at: number; marks?: Record<string, string>; unlaunched?: string[] }>;

export function wakerWokenFile(home: string = os.homedir()): string {
  return path.join(home, ".synap", "waker", "woken.json");
}

/** The waker's memory as the last process saved it; none (or an unreadable file) is an empty memory: every handed session is then fresh. */
export function loadWakerWoken(file: string = wakerWokenFile()): WakerWoken {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: WakerWoken = {};
    for (const [id, r] of Object.entries(raw as Record<string, WakerWoken[string]>)) {
      if (r && Array.isArray(r.sessions) && typeof r.at === "number") out[id] = r;
    }
    return out;
  // empty-ok: no memory is the first start
  } catch {
    return {};
  }
}

/** Writes the waker's memory whole, by a temp file and a rename (the state file's way), so a stop mid-write never leaves half of it. */
export function saveWakerWoken(woken: WakerWoken, file: string = wakerWokenFile()): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeSecretFile(tmp, JSON.stringify(woken, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
