/**
 * One writer at a time for a file several programs change.
 *
 * `writeFileAtomic` stops half-written files, not lost ones: two programs that
 * read, change and write `config.json` at the same moment each keep only their
 * own change, and the other one's agent key is gone.
 *
 * The lock is `<file>.lock` holding the writer's pid. A lock whose process no
 * longer exists is dead and is removed; a live one is waited for, a short time.
 * The pid check only means something on one machine: a HOME shared between
 * machines or containers is not covered.
 */

import fs from "node:fs";
import { processAlive } from "./process-group.js";

const WAIT_MS = 5_000;

/** Another running program holds the lock: nothing was written. */
export class FileBusyError extends Error {
  constructor(file: string, lock: string) {
    super(
      `${file} is being changed by another program, so nothing was written. ` +
        `Try again. If no synap command is running, delete ${lock}.`
    );
    this.name = "FileBusyError";
  }
}

const held = new Set<string>();

/**
 * Run `fn` while this process holds the lock on `file`. `fn` is synchronous and
 * quick: ask the person and call the pod BEFORE taking the lock, never inside.
 */
export function withFileLock<T>(file: string, fn: () => T, opts: { waitMs?: number } = {}): T {
  const lock = `${file}.lock`;
  // A nested call would read what the outer one is about to overwrite.
  if (held.has(lock)) throw new Error(`${lock} is already held by this process`);
  const deadline = Date.now() + (opts.waitMs ?? WAIT_MS);
  while (!createLock(lock)) {
    if (removeDeadLock(lock)) continue;
    if (Date.now() >= deadline) throw new FileBusyError(file, lock);
    sleep(1 + Math.random() * 9);
  }
  held.add(lock);
  try {
    return fn();
  } finally {
    held.delete(lock);
    if (holder(lock) === String(process.pid)) fs.rmSync(lock, { force: true });
  }
}

/** Create the lock with our pid already in it: `link` fails if it exists, and nobody ever sees it empty. */
function createLock(lock: string): boolean {
  const mine = `${lock}.${process.pid}`;
  // A pid, not a secret: no restricted mode.
  fs.writeFileSync(mine, String(process.pid));
  try {
    fs.linkSync(mine, lock);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

function holder(lock: string): string | undefined {
  try {
    return fs.readFileSync(lock, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function isDead(lock: string): boolean {
  const pid = holder(lock);
  if (pid === undefined) return false;
  // Our own pid in a lock we do not hold: an earlier process that had the same number.
  if (Number(pid) !== process.pid && processAlive(Number(pid))) return false;
  // Read again: the writer may have released and exited between the read and the
  // check, and the lock there now would be someone else's.
  return holder(lock) === pid;
}

/** Only the holder of `<lock>.break` removes another's lock, so two waiters cannot remove each other's. */
function removeDeadLock(lock: string): boolean {
  if (!isDead(lock)) return false;
  const breaker = `${lock}.break`;
  if (!createLock(breaker)) {
    if (isDead(breaker)) fs.rmSync(breaker, { force: true });
    return false;
  }
  try {
    if (!isDead(lock)) return false;
    fs.rmSync(lock, { force: true });
    return true;
  } finally {
    fs.rmSync(breaker, { force: true });
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
