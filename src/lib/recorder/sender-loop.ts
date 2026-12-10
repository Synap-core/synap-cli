/**
 * The recorder's sender, run by the worker.
 *
 * Before the recorder was a capability, `synap record start` wrote a second
 * LaunchAgent that ran `synap record send` every minute. A capability has ONE
 * login item per system (the app), and the app should not depend on where a
 * global `synap` lives. The one process every computer that installs from the
 * pod already runs is the worker (`synap worker`, its host runner installed
 * the recorder): it holds this computer's key, it is this same CLI, and it
 * runs at login. So the worker runs the pass every minute while the
 * capability is installed here (its settings file exists).
 *
 * The pass runs as a CHILD process (`<node> <this synap> record send
 * --quiet`): `recordSend` ends a failure with `process.exit`, which must
 * never stop the worker. The child leads its own process group, so a pass
 * that hangs is killed at `timeoutMs` WITH any grandchildren. One
 * pass at a time (the outbox lock `send.lock` also holds across processes).
 * What a pass prints reaches the worker's log only when it differs from the
 * pass before (a broken settings file is said once, not every minute). When
 * no pass runs at all (the worker is stopped), the recorder app says so from
 * `sender.json` (`senderProblem`).
 */

import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { toolSettingsFile } from "./tool.js";

export interface SenderLoopDeps {
  log: (line: string) => void;
  /** Every this long (default 60 s). */
  intervalMs?: number;
  /** A pass is killed after this long (default 15 min: a big clip uploaded over a slow link). */
  timeoutMs?: number;
  /** The capability's settings file: no file, no pass. */
  settingsFile?: string;
  /** argv of the pass (default: this node and this synap entry). */
  argv?: string[];
  spawn?: (argv: string[], timeoutMs: number) => Promise<{ code: number | null; stderr: string }>;
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  clearInterval?: (handle: unknown) => void;
}

/**
 * The synap entry the pass runs: the CLI this module is part of (`dist/index.js`, two folders up), not
 * `process.argv[1]`, which is whatever started this process (a wrapper, a symlink, npx). The argv entry is the
 * fallback only when the sibling entry is not there (running from source).
 */
export function cliEntry(argv1: string | undefined = process.argv[1], here: string = import.meta.url): string {
  const sibling = fileURLToPath(new URL("../../index.js", here));
  if (fs.existsSync(sibling)) return sibling;
  return argv1 && fs.existsSync(argv1) ? fs.realpathSync(argv1) : (argv1 ?? sibling);
}

export function senderArgv(execPath: string = process.execPath, entry: string = cliEntry()): string[] {
  return [execPath, entry, "record", "send", "--quiet"];
}

/** Run one pass; on timeout the whole process group gets SIGTERM, then SIGKILL 10 s later. */
export function spawnPass(argv: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    // `--quiet` prints only what changed (a clip sent, refused, retried): both streams reach the worker's log.
    const child = nodeSpawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    const keep = (c: Buffer) => {
      output = (output + c.toString()).slice(-4000);
    };
    const group = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
        // empty-ok: the group is already gone (the pass ended between the timer and the kill).
      } catch {}
    };
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      output += `\nkilled after ${Math.round(timeoutMs / 1000)} s`;
      group("SIGTERM");
      hard = setTimeout(() => group("SIGKILL"), 10_000);
      hard.unref();
    }, timeoutMs);
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (hard) clearTimeout(hard);
      // Whatever the pass left behind in its group goes with it.
      group("SIGTERM");
      resolve({ code, stderr: output });
    });
  });
}

/**
 * Start the minute pass; returns the stop function. `tick` is exported on the
 * handle for tests (one pass now, resolved when it ends or is skipped).
 */
export function startRecorderSender(deps: SenderLoopDeps): { stop: () => void; tick: () => Promise<"ran" | "skipped" | "busy"> } {
  const settingsFile = deps.settingsFile ?? toolSettingsFile();
  const argv = deps.argv ?? senderArgv();
  const spawn = deps.spawn ?? spawnPass;
  const timeoutMs = deps.timeoutMs ?? 15 * 60_000;
  let running = false;
  let lastSaid = "";
  const tick = async (): Promise<"ran" | "skipped" | "busy"> => {
    if (running) return "busy";
    if (!fs.existsSync(settingsFile)) return "skipped";
    running = true;
    try {
      const { code, stderr } = await spawn(argv, timeoutMs);
      // Exit 2: some clips will be retried (said per clip); anything else non-zero is a failed pass.
      const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean).slice(-10);
      if (code !== 0 && code !== 2) lines.push(`the send pass ended ${code === null ? "without an exit code (killed or not started)" : `with exit ${code}`}`);
      // The same words as the pass before (timestamps aside) are not news.
      const said = lines.map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, "")).join("\n");
      if (said !== lastSaid) for (const line of lines) deps.log(`recorder: ${line}`);
      lastSaid = said;
      return "ran";
    } finally {
      running = false;
    }
  };
  const every = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const handle = every(() => void tick(), deps.intervalMs ?? 60_000);
  handle.unref?.();
  return {
    tick,
    stop: () => (deps.clearInterval ?? ((h: unknown) => clearInterval(h as NodeJS.Timeout)))(handle),
  };
}

/** The sender beside a host runner, on a Mac only (the recorder is macOS-only); returns its stop. */
export function startRecorderSenderOnMac(log: (line: string) => void): () => void {
  if (process.platform !== "darwin") return () => {};
  return startRecorderSender({ log }).stop;
}
