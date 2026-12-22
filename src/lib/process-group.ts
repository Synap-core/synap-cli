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
import fs from "node:fs";
import path from "node:path";
import { writeSecretFile } from "./atomic-file.js";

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

/** One `ps` field of process `pid` (`lstart`, `comm`), or undefined when there is no such process or `ps` cannot say (Windows). */
function psField(pid: number, field: "lstart" | "comm"): string | undefined {
  if (process.platform === "win32" || !processAlive(pid)) return undefined;
  // empty-ok: ps found no such process (it ended meanwhile) or is not there to ask: the field is unknown, and sameProcess then falls back to the process being alive.
  try {
    return execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 5_000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** A start read once is read again only after this long: a poll asks every pass (`wakerRunsHostJobs`), one `ps` a minute is plenty. */
const START_CACHE_MS = 60_000;
const startCache = new Map<number, { at: number | undefined; readAt: number }>();

/** When process `pid` started (ms; `ps -o lstart`, to the second), or undefined when there is no such process, or `ps` cannot say. */
export function processStartedAt(pid: number): number | undefined {
  const hit = startCache.get(pid);
  if (hit && Date.now() - hit.readAt < START_CACHE_MS && processAlive(pid)) return hit.at;
  const raw = psField(pid, "lstart");
  const parsed = raw === undefined ? undefined : Date.parse(raw);
  const at = parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined;
  startCache.set(pid, { at, readAt: Date.now() });
  return at;
}

/** The name process `pid` runs (`ps -o comm`, its last path part), or undefined. */
export function processCommand(pid: number): string | undefined {
  const comm = psField(pid, "comm");
  return comm ? comm.split("/").pop() : undefined;
}

/**
 * Whether `pid` is still the process that started at `startedAt` (ms): alive,
 * and started within `slackMs` of it (`ps` says the second). A pid reused by
 * another program is not. A start that moved with the clock (Linux derives it
 * from the wall clock: a clock step shifts it) still matches when the process
 * runs the `command` recorded with it. Where the start cannot be read, its
 * being alive answers.
 */
export function sameProcess(pid: number | undefined, startedAt: number, slackMs = 5_000, command?: string): boolean {
  if (!pid || !processAlive(pid)) return false;
  const at = processStartedAt(pid);
  if (at === undefined || Math.abs(at - startedAt) <= slackMs) return true;
  return command !== undefined && processCommand(pid) === command;
}

/** A process as a file records it (`processFile`): a bare pid from an older file has no start. */
export interface ProcessRecord {
  pid: number;
  startedAt?: number;
  command?: string;
}

/** The record in a process file's text; undefined when it is none. */
export function parseProcessRecord(text: string): ProcessRecord | undefined {
  const bare = Number(text.trim());
  if (Number.isInteger(bare) && bare > 0) return { pid: bare };
  try {
    const o = JSON.parse(text) as { pid?: unknown; startedAt?: unknown; command?: unknown };
    if (typeof o.pid !== "number" || !Number.isInteger(o.pid) || o.pid <= 0) return undefined;
    return {
      pid: o.pid,
      ...(typeof o.startedAt === "number" ? { startedAt: o.startedAt } : {}),
      ...(typeof o.command === "string" ? { command: o.command } : {}),
    };
  } catch {
    // Not JSON, not a pid: no process's record.
    return undefined;
  }
}

/** The OTHER live process a process file names (still that process: `sameProcess`), or undefined (no file, gone, or this one). */
export function liveHolder(file: string): ProcessRecord | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    // No file: nobody holds it.
    return undefined;
  }
  const held = parseProcessRecord(text);
  if (!held || held.pid === process.pid) return undefined;
  const alive = held.startedAt === undefined ? processAlive(held.pid) : sameProcess(held.pid, held.startedAt, undefined, held.command);
  return alive ? held : undefined;
}

/**
 * Write this process into `file` (`{pid, startedAt, command}`), unless another
 * live process holds it: then `{heldBy}`. The release removes the file only
 * while it still names this process. Read back after the write, so of two
 * processes that take it at the same moment only the one that wrote last holds it.
 */
export function takeProcessFile(file: string): { release: () => void } | { heldBy: ProcessRecord } {
  const other = liveHolder(file);
  if (other) return { heldBy: other };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeSecretFile(tmp, JSON.stringify({ ...THIS_PROCESS, command: processCommand(process.pid) }), { mode: 0o600 });
  fs.renameSync(tmp, file);
  const now = liveHolder(file);
  if (now) return { heldBy: now };
  return {
    release: () => {
      try {
        if (parseProcessRecord(fs.readFileSync(file, "utf8"))?.pid === process.pid) fs.unlinkSync(file);
      } catch {
        // Already gone, or taken over by a later process.
      }
    },
  };
}

/** Whether a child started `detached` leads its own process group here. */
export const OWN_GROUP = process.platform !== "win32";

/** Signal the process group `pid` leads. False when there is none any more, or it cannot be signalled. */
export function signalGroup(pid: number | undefined, sig: NodeJS.Signals): boolean {
  // pid 1 (or lower): `kill(-1)` signals every process this user may signal, never one run's group.
  if (!OWN_GROUP || !pid || pid <= 1) return false;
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
