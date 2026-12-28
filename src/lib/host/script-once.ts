/**
 * `script_once`: a short script an agent filed, that a person read, approved
 * and gave a key for in the room. This computer's runner runs it ONCE:
 *
 *   lease (jobKinds ["script_once"]) ─▶ heartbeat running ─▶ check the script
 *   against the fingerprint and the approval ─▶ look for its interpreter ─▶
 *   collect the key ONCE ─▶ run the script with the key on its stdin and as
 *   the one variable of the child process ─▶ finish with the exit code
 *
 * Checks come BEFORE the key is collected: a script that does not match what
 * was approved, or an interpreter that is not here, never gets the key.
 *
 * The key is never an argument (the script is `-c`/`-e` text, the key is not),
 * never written to disk, never in the runner's environment (the child gets a
 * short allow-list of variables plus the one named), never in a log line, a
 * step, an error or the finish. What the script prints is dropped unless the
 * job asked for it; then it is masked (the key and its base64, URL, JSON and
 * hex forms) and capped.
 *
 * HONEST LIMIT: an agent working with the same account on this computer can
 * read back what the script wrote (files, shell history). Only a separate
 * account on this computer closes that.
 */

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { onPath } from "../agent-detect.js";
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
/** Output a job asked for is cut to this many UTF-8 bytes. Mirrors `SCRIPT_ONCE_OUTPUT_CAP`. */
export const SCRIPT_ONCE_OUTPUT_CAP = 16 * 1024;
export const SCRIPT_ONCE_MASK = "[hidden]";
/** Variables no script may take: they steer the program that runs it. Mirrors `SCRIPT_ONCE_ENV_DENIED`. */
const ENV_DENIED = ["PATH", "HOME", "SHELL", "IFS", "ENV", "BASH_ENV", "NODE_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH"];
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** What the child inherits of this process's environment, beside the one variable named. */
const CHILD_ENV_ALLOW = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TZ"];

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** What the person's approval covers, hashed. Mirrors `scriptOnceBindingInput`. */
export function scriptOnceBinding(spec: LeasedScriptOnceJob["spec"]): string {
  return sha256Hex(
    JSON.stringify(["script_once/v1", spec.scriptSha256, spec.interpreter, spec.machineUserId, spec.envName, spec.timeoutSeconds, spec.returnOutput])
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

/** What one run of the child gave back. */
export interface ScriptRun {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** Spawn the program with `stdin` as its input; `env` is its WHOLE environment. */
export type SpawnScript = (
  argv: string[],
  o: { stdin: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal; capture: boolean }
) => Promise<ScriptRun>;

const CAPTURE_CAP = 4 * SCRIPT_ONCE_OUTPUT_CAP;

export const spawnScript: SpawnScript = (argv, o) =>
  new Promise((resolve) => {
    const [program, ...args] = argv;
    const child = spawn(program!, args, {
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so a timeout takes the script's children with it.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const take = (cur: string, chunk: Buffer) => (!o.capture || cur.length >= CAPTURE_CAP ? cur : cur + chunk.toString("utf8"));
    child.stdout.on("data", (c: Buffer) => void (stdout = take(stdout, c)));
    child.stderr.on("data", (c: Buffer) => void (stderr = take(stderr, c)));
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 5_000).unref();
    }, o.timeoutMs);
    const onAbort = () => {
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 5_000).unref();
    };
    o.signal?.addEventListener("abort", onAbort);
    // A script that never reads its input closes the pipe: not an error here.
    child.stdin.on("error", () => {});
    child.stdin.end(o.stdin);
    const done = (exitCode: number | null, signal: string | null) => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, signal, timedOut, stdout, stderr });
    };
    child.on("error", (err) => {
      stderr += `could not start: ${err.message}`;
      done(null, null);
    });
    child.on("close", (code, signal) => done(code, signal));
  });

/** What a `script_once` needs on this computer (`liveScriptOnceContext`; fakes in tests). */
export interface ScriptOnceContext {
  podUrl: string;
  /** This computer's own key: collects the script's key. */
  computerKey: string;
  pathEnv: string;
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

/** The argv that runs `script` under `interpreter`: the script is the program's own `-c`/`-e` text, so stdin stays free for the key. */
export function scriptArgv(interpreterPath: string, interpreter: string, script: string): string[] {
  return [interpreterPath, interpreter === "node" ? "-e" : "-c", script];
}

/** The child's whole environment: an allow-list of this process's, then the one variable. */
export function childEnv(base: NodeJS.ProcessEnv, name: string, value: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of CHILD_ENV_ALLOW) if (typeof base[k] === "string") env[k] = base[k]!;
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
    const interpreterPath = onPath(spec.interpreter, d.pathEnv, d.platform);
    if (!interpreterPath) return await finish("failed", `${spec.interpreter} is not installed on this computer: nothing was run and no key was collected`);
    steps.push({ name: "check the script", ok: true, detail: `sha256 ${spec.scriptSha256.slice(0, 12)}…, ${spec.interpreter} at ${path.basename(interpreterPath)}` });

    if (d.signal?.aborted) {
      if (d.signal.reason === ABORT_LOST) {
        say("the lease was lost; not reported");
        return null;
      }
      if (d.signal.reason === ABORT_RUNNER_STOPPED) return await finish("infra", "the host runner was stopped mid-job");
      return await finish("stopped", "a person asked to stop this job");
    }

    try {
      key = await collectScriptKey(d, job);
    } catch (err) {
      if (err instanceof HostLeaseLostError) throw err;
      return await finish("failed", `the key was not handed out: ${(err as Error).message}. Ask for the script again`);
    }
    steps.push({ name: "collect the key", ok: true });

    const run = await d.run(scriptArgv(interpreterPath, spec.interpreter, spec.script), {
      stdin: `${key}\n`,
      env: childEnv(d.env, spec.envName, key),
      timeoutMs: spec.timeoutSeconds * 1000,
      ...(d.signal ? { signal: d.signal } : {}),
      capture: spec.returnOutput,
    });
    const durationMs = Date.now() - startedAt;
    const cap = (s: string) => {
      const masked = maskKey(s, key!);
      const buf = Buffer.from(masked, "utf8");
      return buf.length > SCRIPT_ONCE_OUTPUT_CAP ? buf.subarray(0, SCRIPT_ONCE_OUTPUT_CAP).toString("utf8") : masked;
    };
    const output: Record<string, unknown> = {
      exitCode: run.exitCode,
      durationMs,
      ...(run.signal ? { signal: run.signal } : {}),
      ...(run.timedOut ? { timedOut: true } : {}),
      ...(spec.returnOutput ? { stdout: cap(run.stdout), stderr: cap(run.stderr) } : {}),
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
    // The reference goes; the child's stdin was the only place it was written.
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
  return { podUrl, computerKey, pathEnv: process.env.PATH ?? "", platform: process.platform, fetchImpl: fetch, env: process.env, run: spawnScript };
}
