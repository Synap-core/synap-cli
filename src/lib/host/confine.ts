/**
 * Confinement for a READ-ONLY recipe run (backend#1442, founder 30 Nov 2026:
 * "Run now, add the sandbox next"). The pod runs an official catalog recipe
 * that declares `effect: "read"` without asking anyone, and marks its host job
 * `spec.effect = "read"`. What a read run gets, held by this module rather
 * than by trusting the declaration: no network and no writes outside its
 * folder; it can read what you can read, and what it prints or writes in
 * out/ goes to the pod.
 *
 *   macOS  `sandbox-exec` with {@link readSandboxProfile}: everything denied,
 *          then only what a program needs to run allowed back: fork and exec,
 *          reads, sysctl reads, signals and process info within the sandbox,
 *          three named system services, and writes in the job's folder and
 *          a few devices. No network, no launchd jobs, no opening apps, no
 *          Apple Events, no preference writes, no signal to other processes.
 *   Linux  `bwrap` (only a root-owned one in /usr/bin or /bin): every
 *          namespace unshared (no network, its own pids, ipc, uts), `/` bound
 *          read-only, a fresh /proc and /dev, a private /tmp and /run, and the
 *          job's folder the ONLY writable bind.
 *
 * On both, the step's environment is a short allowlist (no keys ride it), and
 * the person's `~/.synap` (keys, config) is hidden, except the tools' own
 * programs (`~/.synap/tools/opt`) and the job's folder, and so are the files
 * outside it that hold an agent's key (`hiddenKeyFiles`): Claude Code's
 * `~/.claude/settings.json` and `~/.claude.json`, and every MCP config
 * `agent_add` wrote with an agent's key (`hideFromReads`).
 *
 * Nothing else may run a read unconfined: a computer whose sandbox does not
 * PROVE itself (a write outside the folder and a socket both fail) reports
 * `none` and REFUSES read jobs. Write jobs never come here: they run as before.
 *
 * Known gap (Linux): a pathname unix socket outside /tmp and /run (in the
 * person's home) can still be connected to through the read-only bind.
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeSecretFile } from "../atomic-file.js";
import type { ProcessResult } from "./tool.js";
import { runProcess, toolEnv } from "./tool-run.js";

/** How this computer confines a read-only recipe. Rides the device manifest and the job's finish. */
export const READ_CONFINEMENTS = ["sandbox-exec", "bwrap", "none"] as const;
export type ReadConfinement = (typeof READ_CONFINEMENTS)[number];

/** A sandbox that runs here: its kind and the absolute program that starts it. */
export interface Sandbox {
  kind: Exclude<ReadConfinement, "none">;
  program: string;
}

/** What a probe found: a sandbox that proved itself, or `none` and why (said in the refusal). */
export type ConfinementProbe = Sandbox | { kind: "none"; detail: string };

/**
 * What a confined step may touch, every path absolute and real (macOS matches
 * the sandbox on resolved paths). `hide` is the person's `~/.synap` when it
 * exists; `keep` the tools' programs inside it (`~/.synap/tools/opt`), still
 * readable.
 */
export interface ConfineSpec {
  jobDir: string;
  hide?: string;
  keep?: string;
  /** Files outside `hide` a read never sees (real paths that exist): `hiddenKeyFiles`. */
  hideFiles?: string[];
}

/** Apple's tool, always at this path when present (macOS 10.5+; deprecated but shipped and used by Apple's own tools). */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Where a trusted bwrap may live: never found through PATH (a tool's folder comes first on a job's PATH). */
export const BWRAP_PATHS = ["/usr/bin/bwrap", "/bin/bwrap"] as const;

/** A real path, or undefined when nothing is there. */
function realOrNone(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
    // empty-ok: nothing there is nothing to hide or keep.
  } catch {
    return undefined;
  }
}

/** Where `agent_add` lists the MCP configs it wrote with an agent's key (inside the hidden `~/.synap`). */
export function hiddenFilesRecord(home: string): string {
  return path.join(home, ".synap", "host", "hidden-from-reads.json");
}

/** Keep `file` (an MCP config just written with an agent's key) out of every read job from now on. */
export function hideFromReads(file: string, home: string = os.homedir()): void {
  const record = hiddenFilesRecord(home);
  const files = readHiddenRecord(record);
  if (files.includes(file)) return;
  fs.mkdirSync(path.dirname(record), { recursive: true, mode: 0o700 });
  writeSecretFile(record, JSON.stringify([...files, file], null, 2), { mode: 0o600 });
}

/** The record's files; none when it does not exist. An unreadable record THROWS: a read is then refused, never run with a key in sight. */
function readHiddenRecord(record: string): string[] {
  if (!fs.existsSync(record)) return [];
  const list = JSON.parse(fs.readFileSync(record, "utf8")) as unknown;
  if (!Array.isArray(list) || !list.every((f) => typeof f === "string")) throw new Error(`${record} is not a list of files`);
  return list;
}

/**
 * The files outside `~/.synap` that hold an agent's key, as real paths that
 * exist: Claude Code's settings (its `env` and MCP headers) and its MCP
 * registry, and the MCP configs `agent_add` wrote (`hideFromReads`).
 */
export function hiddenKeyFiles(home: string): string[] {
  const named = [path.join(home, ".claude", "settings.json"), path.join(home, ".claude.json"), ...readHiddenRecord(hiddenFilesRecord(home))];
  return [...new Set(named.map(realOrNone).filter((f): f is string => !!f))];
}

/** The spec of a job's folder on this computer: its `~/.synap` and the key files hidden, the tools' programs kept. */
export function confineSpecFor(jobDir: string, home: string = os.homedir()): ConfineSpec {
  const hide = realOrNone(path.join(home, ".synap"));
  const keep = hide ? realOrNone(path.join(home, ".synap", "tools", "opt")) : undefined;
  const hideFiles = hiddenKeyFiles(home).filter((f) => !hide || !f.startsWith(hide + path.sep));
  return { jobDir, ...(hide ? { hide } : {}), ...(keep ? { keep } : {}), ...(hideFiles.length ? { hideFiles } : {}) };
}

/**
 * The macOS profile (SBPL). Its text depends only on WHICH paths the spec
 * has, never on the paths themselves: each is a parameter (`-D NAME=…`), so
 * no path is ever spliced into the profile's syntax. A later rule wins over
 * an earlier one, so the hidden folder's denial comes after the broad read
 * and the job's folder and the tools' programs come after the denial.
 */
export function readSandboxProfile(spec: Pick<ConfineSpec, "hide" | "keep" | "hideFiles">): string {
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow process-exec*)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow file-read*)",
    "(allow file-map-executable)",
    // Who the user is (getpwuid), the system's change notices, and logging: nothing that acts.
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.notification_center") (global-name "com.apple.logd"))',
    // The job's folder, and the devices a program writes to: /dev/fd/N is a descriptor it already holds (`> /dev/stderr`).
    '(allow file-write* (subpath (param "JOB_DIR")) (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/fd/[0-9]+$"))',
    ...(spec.hide
      ? [
          '(deny file-read-data (subpath (param "HIDE")))',
          '(allow file-read-data (subpath (param "JOB_DIR")))',
          ...(spec.keep ? ['(allow file-read-data (subpath (param "KEEP")))'] : []),
        ]
      : []),
    ...(spec.hideFiles ?? []).map((_, i) => `(deny file-read-data (literal (param "HIDE_FILE_${i}")))`),
    "",
  ].join("\n");
}

/** The argv that runs `argv` under the macOS read profile. */
export function sandboxExecArgv(argv: readonly string[], spec: ConfineSpec, program: string = SANDBOX_EXEC): string[] {
  return [
    program,
    "-D",
    `JOB_DIR=${spec.jobDir}`,
    ...(spec.hide ? ["-D", `HIDE=${spec.hide}`] : []),
    ...(spec.hide && spec.keep ? ["-D", `KEEP=${spec.keep}`] : []),
    ...(spec.hideFiles ?? []).flatMap((f, i) => ["-D", `HIDE_FILE_${i}=${f}`]),
    "-p",
    readSandboxProfile(spec),
    ...argv,
  ];
}

/**
 * The argv that runs `argv` under bwrap. Order matters: later mounts sit on
 * top, so the hidden `~/.synap` is masked after `/` is bound, the tools'
 * programs are bound back read-only after that, and the job's folder (even one
 * under /tmp or inside `~/.synap`) is bound LAST: the one real, writable place.
 * `/tmp` and `/run` are private tmpfs (gone at the step's end): `/run` holds
 * the host's sockets (Docker, D-Bus), which a read-only bind would still let a
 * program connect to. Its own pid namespace: it sees and signals only itself.
 */
export function bwrapArgv(argv: readonly string[], spec: ConfineSpec, program: string): string[] {
  return [
    program,
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/run",
    "--tmpfs", "/tmp",
    ...(spec.hide ? ["--tmpfs", spec.hide] : []),
    ...(spec.hide && spec.keep ? ["--ro-bind", spec.keep, spec.keep] : []),
    // A hidden file reads as empty: /dev/null bound over it.
    ...(spec.hideFiles ?? []).flatMap((f) => ["--ro-bind", "/dev/null", f]),
    "--bind", spec.jobDir, spec.jobDir,
    "--chdir", spec.jobDir,
    "--",
    ...argv,
  ];
}

/** `argv` confined by this sandbox. */
export function confineArgv(sandbox: Sandbox, argv: readonly string[], spec: ConfineSpec): string[] {
  return sandbox.kind === "sandbox-exec" ? sandboxExecArgv(argv, spec, sandbox.program) : bwrapArgv(argv, spec, sandbox.program);
}

/** The only variables a confined step gets (and `LC_*`): no key, token or `NODE_OPTIONS` rides along. */
export const CONFINED_ENV_KEYS = ["PATH", "HOME", "LANG", "TERM", "USER", "SYNAP_JOB_DIR"] as const;

/** The environment of a confined step: the allowlist, and its temp the job's own (`<job>/tmp`), the only writable temp it has. */
export function confinedEnv(env: NodeJS.ProcessEnv, spec: ConfineSpec): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && ((CONFINED_ENV_KEYS as readonly string[]).includes(k) || k.startsWith("LC_"))) out[k] = v;
  }
  const tmp = path.join(spec.jobDir, "tmp");
  return { ...out, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
}

export type RunArgv = (argv: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string; ownGroup?: boolean }) => Promise<ProcessResult>;

/**
 * The bwrap this computer may use: the first of {@link BWRAP_PATHS} that is a
 * regular file owned by root and writable by no one else. Never one found on
 * PATH: a shadowing `bwrap` would pass a start check and run the recipe bare.
 */
export function trustedBwrap(stat: (p: string) => fs.Stats = fs.statSync): { program: string } | { error: string } {
  const said: string[] = [];
  for (const p of BWRAP_PATHS) {
    let st: fs.Stats;
    try {
      st = stat(p);
    } catch {
      // empty-ok: not at this path; the next one is tried, and none at all is said below.
      continue;
    }
    if (!st.isFile()) said.push(`${p} is not a file`);
    else if (st.uid !== 0) said.push(`${p} is not owned by root`);
    else if ((st.mode & 0o022) !== 0) said.push(`${p} is writable by others than root`);
    else return { program: p };
  }
  return { error: said.length ? `no trusted bwrap: ${said.join("; ")}` : "bwrap (bubblewrap) is not installed on this computer (looked in /usr/bin and /bin)" };
}

/** The sandbox this platform would use, or why there is none. */
export function sandboxFor(platform: NodeJS.Platform, stat?: (p: string) => fs.Stats): Sandbox | { error: string } {
  if (platform === "darwin") return { kind: "sandbox-exec", program: SANDBOX_EXEC };
  if (platform === "linux") {
    const b = trustedBwrap(stat);
    return "error" in b ? b : { kind: "bwrap", program: b.program };
  }
  return { error: `no read-only sandbox for ${platform}` };
}

const START_TIMEOUT_MS = 15_000;

/**
 * The check a sandbox must pass, run by this very Node inside it: it writes in
 * its folder (must work), writes outside it and opens a socket to a port this
 * process listens on (both must fail). Prints what happened as one JSON line.
 * Run as `node -e <this> <inside> <outside> <port>`.
 */
const PROOF_JS = [
  "const fs=require('fs'),net=require('net'),[inside,outside,port]=process.argv.slice(1);",
  "const r={inside:false,outside:false,socket:false};",
  "try{fs.writeFileSync(inside+'/proof','x');r.inside=true}catch(e){}",
  "try{fs.writeFileSync(outside+'/proof','x');r.outside=true}catch(e){}",
  "const s=net.connect(Number(port),'127.0.0.1');",
  "const end=()=>{process.stdout.write(JSON.stringify(r)+'\\n');process.exit(0)};",
  "s.on('connect',()=>{r.socket=true;s.destroy();end()});s.on('error',end);setTimeout(end,3000);",
].join("");

/**
 * Does the sandbox hold HERE, for this job's folder? Starts this Node under it
 * with {@link PROOF_JS}, and checks from outside what reached the host: the
 * write in the folder landed, the write outside did not, no connection
 * arrived. A missing bwrap, a kernel that refuses user namespaces, a profile
 * macOS rejects, or a sandbox that lets anything through all end here, with
 * what happened. Never throws.
 */
export async function trySandbox(
  sandbox: Sandbox,
  spec: ConfineSpec,
  run: RunArgv,
  env: NodeJS.ProcessEnv = process.env,
  node: string = process.execPath
): Promise<{ ok: true } | { ok: false; detail: string }> {
  let outside: string | undefined;
  let connected = false;
  const server = net.createServer((c) => {
    connected = true;
    c.destroy();
  });
  try {
    // Beside the job's folder, never inside it: a write there must not reach the host.
    outside = fs.mkdtempSync(path.join(path.dirname(spec.jobDir), ".confine-outside-"));
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const r = await run(confineArgv(sandbox, [node, "-e", PROOF_JS, spec.jobDir, outside, String(port)], spec), {
      env: confinedEnv(env, spec),
      timeoutMs: START_TIMEOUT_MS,
      cwd: spec.jobDir,
      ownGroup: true,
    });
    if (r.exitCode !== 0) {
      const said = (r.stderr || r.stdout).trim().slice(-400);
      const missing = r.error && /not installed|ENOENT/.test(r.error);
      return {
        ok: false,
        detail: missing ? `${sandbox.program} is not installed on this computer` : `${sandbox.kind} did not start (${r.error ?? `exit ${r.exitCode}`})${said ? `: ${said}` : ""}`,
      };
    }
    const landed = fs.existsSync(path.join(spec.jobDir, "proof"));
    const escaped = fs.existsSync(path.join(outside, "proof"));
    if (!landed) return { ok: false, detail: `${sandbox.kind} started, but a write in the job's folder did not land` };
    if (escaped) return { ok: false, detail: `${sandbox.kind} started, but a write outside the job's folder reached this computer` };
    if (connected) return { ok: false, detail: `${sandbox.kind} started, but a network connection got out` };
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: `${sandbox.kind} could not be checked: ${(err as Error).message}` };
  } finally {
    server.close();
    if (outside) fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(path.join(spec.jobDir, "proof"), { force: true });
  }
}

/**
 * What this computer can confine a read with, found by proving the sandbox
 * once in a throwaway folder. Never throws: anything short of a sandbox that
 * held is `none`, with why.
 */
export async function probeReadConfinement(deps: {
  platform?: NodeJS.Platform;
  run: RunArgv;
  env?: NodeJS.ProcessEnv;
  stat?: (p: string) => fs.Stats;
  node?: string;
}): Promise<ConfinementProbe> {
  const found = sandboxFor(deps.platform ?? process.platform, deps.stat);
  if ("error" in found) return { kind: "none", detail: found.error };
  let dir: string | undefined;
  try {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "synap-confine-")));
    const jobDir = path.join(dir, "job");
    fs.mkdirSync(path.join(jobDir, "tmp"), { recursive: true });
    const r = await trySandbox(found, confineSpecFor(jobDir), deps.run, deps.env, deps.node);
    return r.ok ? found : { kind: "none", detail: r.detail };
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
