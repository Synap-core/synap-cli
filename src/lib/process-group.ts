/**
 * Processes and process groups, the one place the CLI asks about them.
 *
 * A child started in its own process group (POSIX `detached`: the child's pid
 * is its group's id; not on Windows): a signal to the group reaches everything
 * it started, and the group can be checked for, and stopped, after the process
 * that started it is gone: the worker's runs, the host runner's tool steps, the
 * recorder's send pass. A pid read back from a file is checked against when
 * that process started (`sameProcess`), so a pid reused by another program is
 * never taken for it.
 */

import { execFileSync, type ChildProcess } from "node:child_process";

/** Whether `pid` is a live process. EPERM: it exists, it is only not ours to signal. */
export function processAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** This process, as a file records it: its pid and when it started (ms). */
export const THIS_PROCESS: { pid: number; startedAt: number } = {
  pid: process.pid,
  startedAt: Date.now() - Math.round(process.uptime() * 1000),
};

/**
 * When process `pid` started (ms; `ps -o lstart`, to the second), or
 * undefined when there is no such process, or `ps` cannot say (Windows).
 */
export function processStartedAt(pid: number): number | undefined {
  if (process.platform === "win32" || !processAlive(pid)) return undefined;
  let out: string;
  // empty-ok: ps found no such process (it ended meanwhile) or is not there to ask: the start is unknown, and sameProcess then falls back to the process being alive.
  try {
    out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 5_000 });
  } catch {
    return undefined;
  }
  const at = Date.parse(out.trim());
  return Number.isFinite(at) ? at : undefined;
}

/**
 * Whether `pid` is still the process that started at `startedAt` (ms): alive,
 * and started within `slackMs` of it (`ps` says the second). A pid reused by
 * another program is not. Where the start cannot be read, its being alive answers.
 */
export function sameProcess(pid: number | undefined, startedAt: number, slackMs = 5_000): boolean {
  if (!pid || !processAlive(pid)) return false;
  const at = processStartedAt(pid);
  return at === undefined || Math.abs(at - startedAt) <= slackMs;
}

/** Whether a child started `detached` leads its own process group here. */
export const OWN_GROUP = process.platform !== "win32";

/** Signal the process group `pid` leads. False when there is none any more, or it cannot be signalled. */
export function signalGroup(pid: number | undefined, sig: NodeJS.Signals): boolean {
  if (!OWN_GROUP || !pid) return false;
  // empty-ok: a group that cannot be signalled is answered false; the caller signals the child itself or moves on.
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Signal a child's whole group when it leads one (`ownGroup`), else (or when the group is gone) the child itself. */
export function signalChild(child: ChildProcess, sig: NodeJS.Signals, ownGroup: boolean): void {
  if (ownGroup && signalGroup(child.pid, sig)) return;
  child.kill(sig);
}

/**
 * Stop what `pid` started after the process that started it is gone: its whole
 * group, or on Windows, where it leads none, the process itself. False when
 * there is nothing left to signal.
 */
export function signalTree(pid: number | undefined, sig: NodeJS.Signals): boolean {
  if (OWN_GROUP) return signalGroup(pid, sig);
  if (!pid) return false;
  // empty-ok: a process that cannot be signalled is answered false, as a group is.
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the process group `pid` leads still holds a process (on Windows,
 * where there are no groups: whether the process itself is alive). EPERM: it
 * exists, it is only not ours to signal.
 */
export function groupAlive(pid: number | undefined): boolean {
  if (!OWN_GROUP) return processAlive(pid);
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
