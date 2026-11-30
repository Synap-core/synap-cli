/**
 * Confinement for a READ-ONLY recipe run (backend#1442, founder 30 Nov 2026:
 * "Run now, add the sandbox next"). The pod runs an official catalog recipe
 * that declares `effect: "read"` without asking anyone, and marks its host job
 * `spec.effect = "read"`. "Read" means the run changes nothing outside its own
 * folder and sends nothing anywhere; this module is how the runner holds a
 * step to that, instead of trusting the declaration:
 *
 *   macOS  `sandbox-exec` with {@link READ_SANDBOX_PROFILE}: no network at
 *          all (sockets, local ones included), no file write outside the
 *          job's folder (its own temp is inside it) and a few devices.
 *   Linux  `bwrap`: a new network namespace (no route out, only its own
 *          loopback), `/` bound read-only, a private `/tmp` and `/run`, a
 *          fresh `/dev`, and the job's folder the ONLY writable bind.
 *
 * Reads stay allowed on both: a recipe reads its programs, its index, its
 * libraries wherever they are installed.
 *
 * Nothing else may run a read unconfined: a computer with neither (no bwrap,
 * a kernel without user namespaces, Windows) reports `none` and REFUSES read
 * jobs; the pod can then require confinement before it honours a read.
 * Write jobs never come here: they run as before.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProcessResult } from "./tool.js";
import { runProcess, toolEnv } from "./tool-run.js";

/** How this computer confines a read-only recipe. Rides the device manifest and the job's finish. */
export const READ_CONFINEMENTS = ["sandbox-exec", "bwrap", "none"] as const;
export type ReadConfinement = (typeof READ_CONFINEMENTS)[number];

/** What a probe found: the mechanism, and when it is `none`, why (said in the refusal). */
export interface ConfinementProbe {
  kind: ReadConfinement;
  detail?: string;
}

/** The job's folder (always absolute and real: macOS matches the sandbox on resolved paths). */
export interface ConfineSpec {
  jobDir: string;
}

/** Apple's tool, always at this path when present (macOS 10.5+; deprecated but shipped and used by Apple's own tools). */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * The macOS profile (SBPL). Static: the job's folder is a parameter
 * (`-D JOB_DIR=…`), so no path is ever spliced into the profile's syntax.
 * `(allow default)` then the two denials keep everything a program needs to
 * start (dyld, Mach lookups, reads) and remove what a read must not do.
 */
export const READ_SANDBOX_PROFILE = `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write*
  (subpath (param "JOB_DIR"))
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/tty")
  (literal "/dev/dtracehelper")
  (regex #"^/dev/fd/[0-9]+$"))
`;

/** The argv that runs `argv` under the macOS read profile. */
export function sandboxExecArgv(argv: readonly string[], spec: ConfineSpec): string[] {
  return [SANDBOX_EXEC, "-D", `JOB_DIR=${spec.jobDir}`, "-p", READ_SANDBOX_PROFILE, ...argv];
}

/**
 * The argv that runs `argv` under bwrap. Order matters: later mounts sit on
 * top, so the job's folder (even one under /tmp or /run) is bound LAST and is
 * the one real, writable place. `/tmp` and `/run` are private tmpfs (gone at
 * the step's end): `/run` holds the host's sockets (Docker, D-Bus), which a
 * read-only bind would still let a program connect to.
 */
export function bwrapArgv(argv: readonly string[], spec: ConfineSpec, bwrap = "bwrap"): string[] {
  return [
    bwrap,
    "--unshare-net",
    "--unshare-ipc",
    "--die-with-parent",
    "--new-session",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--tmpfs", "/run",
    "--tmpfs", "/tmp",
    "--bind", spec.jobDir, spec.jobDir,
    "--chdir", spec.jobDir,
    "--",
    ...argv,
  ];
}

/** `argv` confined by `kind`; `none` has no confined form (the caller refuses instead). */
export function confineArgv(kind: Exclude<ReadConfinement, "none">, argv: readonly string[], spec: ConfineSpec): string[] {
  return kind === "sandbox-exec" ? sandboxExecArgv(argv, spec) : bwrapArgv(argv, spec);
}

/** The environment of a confined step: its temp is the job's own (`<job>/tmp`), the only writable temp it has. */
export function confinedEnv(env: NodeJS.ProcessEnv, spec: ConfineSpec): NodeJS.ProcessEnv {
  const tmp = path.join(spec.jobDir, "tmp");
  return { ...env, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
}

export type RunArgv = (argv: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string }) => Promise<ProcessResult>;

/** The mechanism this platform would use, or none. */
export function mechanismFor(platform: NodeJS.Platform): Exclude<ReadConfinement, "none"> | null {
  if (platform === "darwin") return "sandbox-exec";
  if (platform === "linux") return "bwrap";
  return null;
}

const START_TIMEOUT_MS = 15_000;

/**
 * Does the sandbox START here, for this job's folder? Runs `/bin/sh -c 'exit 0'`
 * under it: a missing bwrap, a kernel that refuses user namespaces (AppArmor's
 * `apparmor_restrict_unprivileged_userns`), a profile macOS rejects, all end
 * here with what the wrapper said. Never throws.
 */
export async function trySandbox(
  kind: Exclude<ReadConfinement, "none">,
  spec: ConfineSpec,
  run: RunArgv,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    const r = await run(confineArgv(kind, ["/bin/sh", "-c", "exit 0"], spec), { env, timeoutMs: START_TIMEOUT_MS, cwd: spec.jobDir });
    if (r.exitCode === 0) return { ok: true };
    const said = (r.stderr || r.stdout).trim().slice(-400);
    const missing = r.error && /not installed|ENOENT/.test(r.error);
    return {
      ok: false,
      detail: missing
        ? `${kind === "bwrap" ? "bwrap (bubblewrap)" : SANDBOX_EXEC} is not installed on this computer`
        : `${kind} did not start (${r.error ?? `exit ${r.exitCode}`})${said ? `: ${said}` : ""}`,
    };
  } catch (err) {
    return { ok: false, detail: `${kind} did not start: ${(err as Error).message}` };
  }
}

/**
 * What this computer can confine a read with, found by really starting the
 * sandbox once in a throwaway folder. Never throws: anything short of a
 * started sandbox is `none`, with why.
 */
export async function probeReadConfinement(deps: { platform?: NodeJS.Platform; run: RunArgv; env?: NodeJS.ProcessEnv }): Promise<ConfinementProbe> {
  const platform = deps.platform ?? process.platform;
  const kind = mechanismFor(platform);
  if (!kind) return { kind: "none", detail: `no read-only sandbox for ${platform}` };
  let dir: string | undefined;
  try {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "synap-confine-")));
    const r = await trySandbox(kind, { jobDir: dir }, deps.run, deps.env);
    return r.ok ? { kind } : { kind: "none", detail: r.detail };
  } catch (err) {
    return { kind: "none", detail: `the sandbox check could not run: ${(err as Error).message}` };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A failed probe is tried again after this long (bwrap installed meanwhile); a working one is kept. */
export const PROBE_RETRY_MS = 10 * 60_000;

/** One probe per process, shared by the lease manifest and every read job. */
export function cachedReadConfinement(probe: () => Promise<ConfinementProbe>, now: () => number = Date.now): () => Promise<ConfinementProbe> {
  let last: { at: number; result: Promise<ConfinementProbe> } | undefined;
  return async () => {
    if (last) {
      const r = await last.result;
      if (r.kind !== "none" || now() - last.at < PROBE_RETRY_MS) return r;
    }
    last = { at: now(), result: probe() };
    return last.result;
  };
}

/** This computer's answer, probed once per process (the lease manifest and every read job share it). */
export const thisComputerReadConfinement: () => Promise<ConfinementProbe> = cachedReadConfinement(() =>
  probeReadConfinement({ run: runProcess, env: toolEnv() })
);
