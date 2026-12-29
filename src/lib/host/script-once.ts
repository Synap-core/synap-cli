/**
 * `script_once`: a short script an agent filed, that a person read, approved
 * and gave a key for in the room. This computer's runner runs it ONCE:
 *
 *   lease (jobKinds ["script_once"]) ─▶ heartbeat running ─▶ check the script
 *   against the fingerprint and the approval ─▶ find its interpreter at a
 *   FIXED system path ─▶ collect the key ONCE ─▶ re-check stop and lease right
 *   before the spawn ─▶ run the script with the key as the ONE variable of the
 *   child ─▶ finish with the exit code and the duration
 *
 * Checks come BEFORE the key is collected: a script that does not match what
 * was approved, or an interpreter that is not here, never gets the key.
 *
 * The key travels in ONE channel: the child's environment variable. Never an
 * argument (the script is `-c`/`-e` text), never stdin, never written to disk,
 * never in the runner's environment, never in a log line, a step, an error or
 * the finish. The child gets a short allow-list of variables, a FIXED `PATH`
 * of system folders (no user folder first or at all), an empty private working
 * folder that is also its `TMPDIR` (and its `HOME`, unless the person approved
 * `useMyLogins`: then `HOME` is their real one) and is removed afterwards, and
 * `zsh -f` / `python3 -I` / `bash --noprofile --norc`. What the script prints is not captured and never sent:
 * only the exit code and the duration go back (v1 has no output).
 *
 * The child's process group is ended some moments after it exits, so a child
 * that outlives the script cannot hang the runner or keep the key in its
 * environment. A script that must leave a daemon behind has to leave its
 * process group (`setsid`); it is not a sandbox.
 *
 * HONEST LIMIT: the pod never shows the agent the key, but an agent working
 * with the same account on this computer is not walled off from it: the CLI
 * profile holds this computer's own key (it can lease this job and collect the
 * key itself), and it can read the script's environment while it runs and
 * what the script wrote. Only a separate account on this computer closes that.
 */

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunnerDeps } from "./lease.js";
import {
  ABORT_LOST,
  ABORT_RUNNER_STOPPED,
  fitFinishBody,
  HostLeaseLostError,
  type FetchLike,
  type FinishBody,
  type FinishStep,
  type HeldJob,
  type HostHub,
  type LeasedScriptOnceJob,
} from "./wire.js";

export const SCRIPT_ONCE_INTERPRETERS = ["sh", "bash", "zsh", "node", "python3"] as const;
export const SCRIPT_ONCE_MASK = "[hidden]";
/** The folders of the operating system: owned by an administrator (root). */
export const SYSTEM_INTERPRETER_DIRS = ["/usr/bin", "/bin"];
/**
 * The folders a package manager fills. NOT administrator-owned: on a Mac,
 * Homebrew leaves `/usr/local/bin` and `/opt/homebrew/bin` writable by the
 * person's own account, so a program there can be replaced by anything that
 * runs as them. Used only when no system folder holds the interpreter (`node`
 * and a current `python3` are often only here).
 */
export const PACKAGE_MANAGER_DIRS = ["/usr/local/bin", "/opt/homebrew/bin"];
/**
 * Where an interpreter is looked for, in this order, and only here: the
 * system folders first, then the package managers'. Never a folder of the
 * user's own (`~/bin`, `~/.local/bin`, a version manager's shims), so a
 * script's author cannot put a program of that name first.
 */
export const INTERPRETER_DIRS = [...SYSTEM_INTERPRETER_DIRS, ...PACKAGE_MANAGER_DIRS];
/** The child's whole `PATH`: system folders first, then the package managers', nothing of the user's. */
export const CHILD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin";
/** After the child exits, how long before its process group is ended. */
export const EXIT_GRACE_MS = 500;
/** Variables no script may take: they steer the program that runs it. Mirrors `SCRIPT_ONCE_ENV_DENIED`. */
const ENV_DENIED = ["PATH", "HOME", "SHELL", "IFS", "ENV", "BASH_ENV", "NODE_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH"];
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** What the child inherits of this process's environment, beside the one variable named. `PATH` and `TMPDIR` are set, not inherited. */
const CHILD_ENV_ALLOW = ["USER", "LOGNAME", "LANG", "LC_ALL", "TZ"];

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** What the person's approval covers, hashed. Mirrors `scriptOnceBindingInput`. */
export function scriptOnceBinding(spec: LeasedScriptOnceJob["spec"]): string {
  return sha256Hex(
    JSON.stringify(["script_once/v3", spec.scriptSha256, spec.interpreter, spec.machineUserId, spec.envName, spec.timeoutSeconds, spec.useMyLogins === true])
  );
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64Of(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64[a >> 2]!;
    out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    out += b === undefined ? "=" : B64[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    out += c === undefined ? "=" : B64[c & 63]!;
  }
  return out;
}

/**
 * Every form of `value` a script's output may carry it in. Mirrors
 * `scriptOnceSecretForms` (backend `@synap-core/types/host-jobs`): the same
 * list, so the runner and the pod mask the same strings.
 */
export function secretForms(value: string): string[] {
  if (value === "") return [];
  const forms = new Set<string>([value]);
  const bytes = new TextEncoder().encode(value);
  for (let lead = 0; lead < 3; lead++) {
    const padded = new Uint8Array(lead + bytes.length);
    padded.set(bytes, lead);
    const full = base64Of(padded).replace(/=+$/, "");
    const skip = lead === 0 ? 0 : lead === 1 ? 2 : 3;
    const tail = (bytes.length + lead) % 3 === 0 ? 0 : 1;
    const core = full.slice(skip, full.length - tail);
    if (core.length >= 6) for (const f of [core, core.replace(/\+/g, "-").replace(/\//g, "_")]) forms.add(f);
    if (lead === 0) {
      const padFull = base64Of(bytes);
      forms.add(padFull);
      forms.add(padFull.replace(/\+/g, "-").replace(/\//g, "_"));
      forms.add(padFull.replace(/=+$/, ""));
      forms.add(padFull.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"));
    }
  }
  forms.add(encodeURIComponent(value));
  forms.add(encodeURI(value));
  forms.add(JSON.stringify(value).slice(1, -1));
  forms.add(Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""));
  return [...forms].filter((f) => f.length > 0).sort((a, b) => b.length - a.length);
}

export function maskKey(text: string, value: string): string {
  let out = text;
  for (const form of secretForms(value)) out = out.split(form).join(SCRIPT_ONCE_MASK);
  return out;
}

/** What one run of the child gave back: no output, only how it ended. */
export interface ScriptRun {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
}

/** Spawn the program; `env` is its WHOLE environment, `cwd` its working folder. */
export type SpawnScript = (
  argv: string[],
  o: { env: Record<string, string>; cwd: string; timeoutMs: number; signal?: AbortSignal; graceMs?: number }
) => Promise<ScriptRun>;

export const spawnScript: SpawnScript = (argv, o) =>
  new Promise((resolve) => {
    const [program, ...args] = argv;
    const child = spawn(program!, args, {
      env: o.env,
      cwd: o.cwd,
      // Nothing is fed to it and nothing is read from it: the key is in its environment only.
      stdio: ["ignore", "ignore", "ignore"],
      // Its own process group, so a timeout, a stop and the end of the run take its children with it.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let timedOut = false;
    let settled = false;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
        // empty-ok: the group already ended, which is what this asks for; nothing to say or do.
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
    }, o.timeoutMs);
    const onAbort = () => {
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
    };
    o.signal?.addEventListener("abort", onAbort);
    const done = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, signal, timedOut });
    };
    child.on("error", () => done(null, null));
    // Settled on `exit`, never on the streams (there are none). A short grace,
    // then the child's process group only is ended, so nothing it left behind
    // outlives the run holding the key in its environment.
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        killGroup("SIGKILL");
        done(code, signal);
      }, o.graceMs ?? EXIT_GRACE_MS);
    });
  });

/** What a `script_once` needs on this computer (`liveScriptOnceContext`; fakes in tests). */
export interface ScriptOnceContext {
  podUrl: string;
  /** This computer's own key: collects the script's key. */
  computerKey: string;
  /** Where interpreters are looked for (fixed system folders). */
  interpreterDirs: string[];
  /** The child's whole `PATH`. */
  childPath: string;
  platform: NodeJS.Platform;
  fetchImpl: FetchLike;
  /** This process's environment: the child inherits a short allow-list of it. */
  env: NodeJS.ProcessEnv;
  run: SpawnScript;
}

const podBase = (podUrl: string) => podUrl.replace(/\/+$/, "");

/**
 * The script's key, once. THROWS with the pod's refusal words (never the key)
 * and `HostLeaseLostError` when the lease went elsewhere.
 */
export async function collectScriptKey(c: Pick<ScriptOnceContext, "podUrl" | "computerKey" | "fetchImpl">, job: HeldJob): Promise<string> {
  const res = await c.fetchImpl(`${podBase(c.podUrl)}/api/hub/host-jobs/${encodeURIComponent(job.id)}/script-secret`, {
    method: "POST",
    headers: { Authorization: `Bearer ${c.computerKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ leaseId: job.leaseId }),
    signal: AbortSignal.timeout(30_000),
  });
  // empty-ok: an unreadable body is said by its status below.
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let code: string | undefined;
    try {
      const b = JSON.parse(text) as { code?: unknown };
      code = typeof b.code === "string" ? b.code.slice(0, 60) : undefined;
    } catch {
      code = undefined;
    }
    if (res.status === 404 || (res.status === 409 && code === "LEASE_LOST")) throw new HostLeaseLostError(job.id, res.status);
    throw new Error(`the pod refused (HTTP ${res.status}${code ? ` ${code}` : ""})`);
  }
  let a: { value?: unknown };
  try {
    a = JSON.parse(text) as { value?: unknown };
  } catch {
    throw new Error("the pod's answer is not JSON");
  }
  if (typeof a.value !== "string" || !a.value) throw new Error("the pod's answer holds no key");
  return a.value;
}

/**
 * The interpreter, at a fixed absolute path: the first of `dirs` (system
 * folders) that holds an executable file of that name. Never searched on the
 * user's own `PATH`.
 */
export function findInterpreter(name: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const file = path.join(dir, name);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * The argv that runs `script` under `interpreter` at its absolute path: the
 * script is the program's own `-c`/`-e` text, started with the flags that keep
 * the program from reading the user's own startup files.
 */
export function scriptArgv(interpreterPath: string, interpreter: string, script: string): string[] {
  switch (interpreter) {
    case "node":
      return [interpreterPath, "-e", script];
    case "python3":
      return [interpreterPath, "-I", "-c", script];
    case "zsh":
      return [interpreterPath, "-f", "-c", script];
    case "bash":
      return [interpreterPath, "--noprofile", "--norc", "-c", script];
    default:
      return [interpreterPath, "-c", script];
  }
}

/**
 * The child's whole environment: an allow-list of this process's, a fixed
 * `PATH`, then its own private folder as `TMPDIR` and, by default, `HOME` (the
 * person's real home, with its keys and shell history, is not handed to a
 * script they did not write), then the one variable. With `useMyLogins` the
 * `HOME` is the person's real one (`home`) and only `TMPDIR` stays private.
 */
export function childEnv(base: NodeJS.ProcessEnv, name: string, value: string, o: { childPath: string; tmpdir?: string; home?: string } = { childPath: CHILD_PATH }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of CHILD_ENV_ALLOW) if (typeof base[k] === "string") env[k] = base[k]!;
  env.PATH = o.childPath;
  if (o.tmpdir) {
    env.TMPDIR = o.tmpdir;
    env.HOME = o.home ?? o.tmpdir;
  }
  env[name] = value;
  return env;
}

/**
 * Work one leased `script_once` to its end. Returns the finish body sent, or
 * null when the lease was lost (nothing more is said to the pod).
 */
export async function runScriptOnce(
  job: LeasedScriptOnceJob,
  d: ScriptOnceContext & {
    hub: Pick<HostHub, "heartbeat" | "finish">;
    log: (line: string) => void;
    /** Aborted by the runner's heartbeat loop (`runJob`) when a person asks to stop or the lease is lost. */
    signal?: AbortSignal;
  }
): Promise<FinishBody | null> {
  const startedAt = Date.now();
  const steps: FinishStep[] = [];
  let key: string | null = null;
  const say = (line: string) => d.log(`job ${job.id}: ${key ? maskKey(line, key) : line}`);
  const finish = async (status: FinishBody["status"], why?: string, output?: Record<string, unknown>): Promise<FinishBody | null> => {
    if (why) {
      steps.push({ name: "run the script", ok: false, detail: why });
      say(why);
    }
    const body = fitFinishBody({
      status,
      durationMs: Date.now() - startedAt,
      steps,
      ...(output ? { output } : {}),
      ...(status === "infra" && why ? { infraReason: why } : {}),
    });
    await d.hub.finish(job, body);
    say(`finished ${status}`);
    return { leaseId: job.leaseId, ...body };
  };
  const spec = job.spec;
  try {
    // The key is handed out only while the job runs: this heartbeat comes first.
    const beat = await d.hub.heartbeat(job, "running");
    if (beat.stopRequested) return await finish("stopped", "a person asked to stop this job");

    // What was approved, checked here against what arrived: nothing is collected for a script that differs.
    if (sha256Hex(spec.script) !== spec.scriptSha256) return await finish("failed", "the script does not match its fingerprint: it was not run");
    if (scriptOnceBinding(spec) !== job.approvedBinding) return await finish("failed", "the script does not match what was approved: it was not run");
    if (!ENV_NAME.test(spec.envName) || ENV_DENIED.includes(spec.envName)) return await finish("failed", "that variable name is not allowed: it was not run");
    if (!(SCRIPT_ONCE_INTERPRETERS as readonly string[]).includes(spec.interpreter)) return await finish("failed", `${spec.interpreter} is not an interpreter this runner runs`);
    if (d.platform === "win32") return await finish("failed", "scripts run on macOS and Linux computers only: nothing was run and no key was collected");
    const interpreterPath = findInterpreter(spec.interpreter, d.interpreterDirs);
    if (!interpreterPath) return await finish("failed", `${spec.interpreter} is not installed in a system folder of this computer: nothing was run and no key was collected`);
    // The person's own home is handed over only when they approved it (it is in the binding), and only a real, absolute one.
    const realHome = spec.useMyLogins === true ? d.env.HOME : undefined;
    if (spec.useMyLogins === true && !(typeof realHome === "string" && path.isAbsolute(realHome)))
      return await finish("failed", "this computer's home folder is not known to the runner: nothing was run and no key was collected");
    steps.push({ name: "check the script", ok: true, detail: `sha256 ${spec.scriptSha256.slice(0, 12)}…, ${spec.interpreter} at ${interpreterPath}` });

    /** What an abort or a stop means now: null when there is none, else the outcome to report. */
    const stopped = async (): Promise<{ done: FinishBody | null } | null> => {
      if (!d.signal?.aborted) return null;
      if (d.signal.reason === ABORT_LOST) {
        say("the lease was lost; not reported");
        return { done: null };
      }
      if (d.signal.reason === ABORT_RUNNER_STOPPED) return { done: await finish("infra", "the host runner was stopped mid-job") };
      return { done: await finish("stopped", "a person asked to stop this job") };
    };
    const early = await stopped();
    if (early) return early.done;

    try {
      key = await collectScriptKey(d, job);
    } catch (err) {
      if (err instanceof HostLeaseLostError) throw err;
      return await finish("failed", `the key was not handed out: ${(err as Error).message}. Ask for the script again`);
    }
    steps.push({ name: "collect the key", ok: true });

    // Stop and lease, checked once more right before the spawn: a stop asked
    // while the key was on its way, or a lease that went elsewhere, runs nothing.
    // (A lost lease throws `HostLeaseLostError`: not reported.)
    const again = await d.hub.heartbeat(job, "running");
    if (again.stopRequested) return await finish("stopped", "a person asked to stop this job");
    const late = await stopped();
    if (late) return late.done;

    // An empty folder of its own as the working folder and TMPDIR (and HOME, unless the person's own was approved), removed afterwards.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "synap-script-"));
    let run: ScriptRun;
    try {
      run = await d.run(scriptArgv(interpreterPath, spec.interpreter, spec.script), {
        env: childEnv(d.env, spec.envName, key, { childPath: d.childPath, tmpdir: work, ...(realHome ? { home: realHome } : {}) }),
        cwd: work,
        timeoutMs: spec.timeoutSeconds * 1000,
        ...(d.signal ? { signal: d.signal } : {}),
      });
    } finally {
      // A folder that cannot be removed must never lose the result: the finish
      // below still goes, and the leftover is said.
      try {
        fs.rmSync(work, { recursive: true, force: true });
      } catch {
        say("the script's private folder could not be removed; the result is still sent");
      }
    }
    const durationMs = Date.now() - startedAt;
    const output: Record<string, unknown> = {
      exitCode: run.exitCode,
      durationMs,
      ...(run.signal ? { signal: run.signal } : {}),
      ...(run.timedOut ? { timedOut: true } : {}),
    };
    const ok = run.exitCode === 0 && !run.timedOut;
    steps.push({ name: "run the script", ok, detail: run.timedOut ? "timed out" : `exit code ${run.exitCode ?? "none"}` });
    if (d.signal?.aborted && d.signal.reason === ABORT_LOST) return null;
    return await finish(run.timedOut ? "timeout" : ok ? "done" : "failed", undefined, output);
  } catch (err) {
    if (err instanceof HostLeaseLostError) {
      say(`${err.message}; not reported`);
      return null;
    }
    throw err;
  } finally {
    // The reference goes; the child's environment was the only place it was written.
    key = null;
  }
}

/** `runJob`'s door for a `script_once`: a runner without the context finishes it failed, with why. */
export async function runScriptOnceJob(job: LeasedScriptOnceJob, deps: Pick<RunnerDeps, "hub" | "log" | "scriptOnce" | "signal">): Promise<FinishBody | null> {
  if (deps.scriptOnce) return runScriptOnce(job, { ...deps.scriptOnce, hub: deps.hub, log: deps.log, signal: deps.signal });
  const body = fitFinishBody({
    status: "failed" as const,
    steps: [{ name: "run the script", ok: false, detail: "this computer's host runner does not run scripts: the waker does (synap waker install)" }],
  });
  try {
    await deps.hub.finish(job, body);
  } catch (err) {
    if (err instanceof HostLeaseLostError) return null;
    throw err;
  }
  return { leaseId: job.leaseId, ...body };
}

/** The real context on this computer (the waker's runner). */
export function liveScriptOnceContext(podUrl: string, computerKey: string): ScriptOnceContext {
  return { podUrl, computerKey, interpreterDirs: INTERPRETER_DIRS, childPath: CHILD_PATH, platform: process.platform, fetchImpl: fetch, env: process.env, run: spawnScript };
}
