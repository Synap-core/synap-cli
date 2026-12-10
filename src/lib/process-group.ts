/**
 * A child started in its own process group (POSIX `detached`: the child's pid
 * is its group's id; not on Windows): a signal to the group reaches everything
 * it started, and the group can be checked for, and stopped, after the process
 * that started it is gone. The one place the CLI signals a group: the worker's
 * runs, the host runner's tool steps, the recorder's send pass.
 */

import type { ChildProcess } from "node:child_process";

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
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(OWN_GROUP ? -pid : pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
