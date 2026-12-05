/**
 * The recorder's sender, run by the worker (decision for W4 of wave 9691b3ee).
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
 * never stop the worker, and a pass that hangs is killed at `timeoutMs`
 * without touching the worker. One pass at a time (the outbox lock
 * `send.lock` also holds across processes).
 */

import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import { toolSettingsFile } from "./tool.js";

export interface SenderLoopDeps {
  log: (line: string) => void;
  /** Every this long (default 60 s). */
  intervalMs?: number;
  /** A pass is killed after this long (default 15 min: a big clip over a slow link). */
  timeoutMs?: number;
  /** The capability's settings file: no file, no pass. */
  settingsFile?: string;
  /** argv of the pass (default: this node and this synap entry). */
  argv?: string[];
  spawn?: (argv: string[], timeoutMs: number) => Promise<{ code: number | null; stderr: string }>;
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  clearInterval?: (handle: unknown) => void;
}

export function senderArgv(execPath: string = process.execPath, entry: string = process.argv[1] ?? ""): string[] {
  return [execPath, entry, "record", "send", "--quiet"];
}

function spawnPass(argv: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    // `--quiet` prints only what changed (a clip sent, refused, retried): both streams reach the worker's log.
    const child = nodeSpawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGTERM" });
    let stderr = "";
    const keep = (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-4000);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (err) => resolve({ code: null, stderr: err.message }));
    child.on("close", (code) => resolve({ code, stderr }));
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
  const tick = async (): Promise<"ran" | "skipped" | "busy"> => {
    if (running) return "busy";
    if (!fs.existsSync(settingsFile)) return "skipped";
    running = true;
    try {
      const { code, stderr } = await spawn(argv, timeoutMs);
      // Exit 2: some clips will be retried (said per clip on stderr); anything else non-zero is a failed pass.
      for (const line of stderr.split("\n").map((l) => l.trim()).filter(Boolean).slice(-10)) deps.log(`recorder: ${line}`);
      if (code !== 0 && code !== 2) deps.log(`recorder: the send pass ended ${code === null ? "without an exit code (killed or not started)" : `with exit ${code}`}`);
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
