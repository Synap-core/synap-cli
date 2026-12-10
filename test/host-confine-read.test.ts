/**
 * A READ-ONLY recipe runs confined or not at all (backend#1442 runner
 * follow-up; founder 30 Nov 2026: "Run now, add the sandbox next").
 *
 *   - the profiles: macOS `sandbox-exec` denies everything, then allows back
 *     only what a program needs (no network, no launchd job, no app opened,
 *     no Apple Event, no signal outside, writes only in the job's folder);
 *     Linux `bwrap` unshares every namespace, binds `/` read-only, a fresh
 *     /proc, and the job's folder as the ONLY writable bind; both hide
 *     `~/.synap` but the tools' programs; the step's env is an allowlist;
 *   - the probe: bwrap only from a root-owned /usr/bin or /bin, never PATH;
 *     a sandbox must PROVE itself (a write outside and a socket both fail);
 *   - the job loop: a read job on a computer with `none`, or whose sandbox
 *     does not hold, is REFUSED before anything is downloaded or run; a read
 *     job's every step is wrapped by the probed program; a write job is
 *     untouched (never probed); the finish says `readConfinement`;
 *   - a confined step's whole process group ends with it;
 *   - the real sandbox, where this computer has one (skipped cleanly where it
 *     has none; `SYNAP_REQUIRE_SANDBOX=1` turns the skip into a failure, so CI
 *     cannot pass over it silently): writes outside, the network, signals to
 *     other processes, the hidden `~/.synap` (and on macOS a launchd job) all
 *     fail for a read job, while the SAME recipe as a write job succeeds (the
 *     control: the test tells them apart).
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BWRAP_PATHS,
  bwrapArgv,
  cachedReadConfinement,
  confinedEnv,
  confineSpecFor,
  hideFromReads,
  PROBE_RETRY_MS,
  probeReadConfinement,
  readSandboxProfile,
  SANDBOX_EXEC,
  sandboxExecArgv,
  trustedBwrap,
  type ConfinementProbe,
} from "../src/lib/host/confine.js";
import { runJob, type RunnerDeps } from "../src/lib/host/lease.js";
import { isReadJob } from "../src/lib/host/recipe-run.js";
import { leaseManifest } from "../src/lib/host/runner.js";
import { defaultContext, runProcess, toolEnv } from "../src/lib/host/tool-run.js";
import { validateDeviceManifest } from "../src/lib/device-manifest.js";
import type { ProcessResult } from "../src/lib/host/tool.js";
import type { ContainerRuntime } from "../src/lib/host/compose.js";
import type { FinishBody, HostHub, LeasedHostJob } from "../src/lib/host/wire.js";

const JOB_ID = "99999999-8888-4777-8666-555555555555";
const BWRAP = "/usr/bin/bwrap";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "confine-")));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// ─── The profiles ───────────────────────────────────────────────────────────

describe("the read-only profiles", () => {
  const spec = { jobDir: "/work/job-1" };
  const hidden = { jobDir: "/home/a/.synap/tools/work/job-1", hide: "/home/a/.synap", keep: "/home/a/.synap/tools/opt" };

  it("macOS: sandbox-exec, everything denied, then only what a program needs allowed back; the paths are parameters, never spliced", () => {
    const argv = sandboxExecArgv(["/opt/bin/ffmpeg", "-i", "in/a.wav"], spec);
    expect(argv.slice(0, 5)).toEqual([SANDBOX_EXEC, "-D", "JOB_DIR=/work/job-1", "-p", readSandboxProfile(spec)]);
    expect(argv.slice(5)).toEqual(["/opt/bin/ffmpeg", "-i", "in/a.wav"]);
    const profile = readSandboxProfile(spec);
    expect(profile).not.toContain("/work/job-1");
    expect(profile).toMatch(/^\(version 1\)\n\(deny default\)\n/);
    expect(profile).not.toContain("(allow default)");
    const allows = profile.split("\n").filter((l) => l.startsWith("(allow"));
    // Nothing that reaches out or acts through another process.
    for (const l of allows) expect(l).not.toMatch(/network|lsopen|appleevent|job-creation|user-preference-write|iokit|mach-register|ipc-/);
    // Signals and process info only within the sandbox.
    expect(allows.filter((l) => /signal|process-info/.test(l))).toEqual([
      "(allow signal (target same-sandbox))",
      "(allow process-info* (target same-sandbox))",
    ]);
    // Three named services, nothing else looked up.
    const lookups = allows.filter((l) => l.includes("mach-lookup"));
    expect(lookups).toHaveLength(1);
    expect(lookups[0]!.match(/global-name "[^"]+"/g)).toEqual([
      'global-name "com.apple.system.opendirectoryd.libinfo"',
      'global-name "com.apple.system.notification_center"',
      'global-name "com.apple.logd"',
    ]);
    // The only writable places: the job's folder and named devices (no /dev/tty).
    const writes = allows.filter((l) => l.includes("file-write"));
    expect(writes).toEqual(['(allow file-write* (subpath (param "JOB_DIR")) (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/fd/[0-9]+$"))']);
  });

  it("macOS: ~/.synap hidden after the broad read, the job's folder and the tools' programs readable after that", () => {
    const argv = sandboxExecArgv(["x"], hidden);
    expect(argv.slice(1, 7)).toEqual(["-D", `JOB_DIR=${hidden.jobDir}`, "-D", `HIDE=${hidden.hide}`, "-D", `KEEP=${hidden.keep}`]);
    const lines = readSandboxProfile(hidden).split("\n");
    const at = (l: string) => lines.indexOf(l);
    expect(at('(deny file-read-data (subpath (param "HIDE")))')).toBeGreaterThan(at("(allow file-read*)"));
    expect(at('(allow file-read-data (subpath (param "JOB_DIR")))')).toBeGreaterThan(at('(deny file-read-data (subpath (param "HIDE")))'));
    expect(at('(allow file-read-data (subpath (param "KEEP")))')).toBeGreaterThan(at('(deny file-read-data (subpath (param "HIDE")))'));
    expect(readSandboxProfile(hidden)).not.toContain("/home/a");
  });

  it("Linux: bwrap by its absolute path, every namespace unshared, / read-only, a fresh /proc, private /tmp and /run, the job's folder the only writable bind, bound last", () => {
    const argv = bwrapArgv(["ffmpeg", "-i", "x"], spec, BWRAP);
    expect(argv[0]).toBe(BWRAP);
    for (const f of ["--unshare-all", "--die-with-parent", "--new-session"]) expect(argv).toContain(f);
    expect(argv).not.toContain("--share-net");
    const sep = argv.indexOf("--");
    expect(argv.slice(sep + 1)).toEqual(["ffmpeg", "-i", "x"]);
    const opts = argv.slice(1, sep);
    const at = (flag: string, ...rest: string[]) => opts.findIndex((o, i) => o === flag && rest.every((r, j) => opts[i + 1 + j] === r));
    expect(at("--ro-bind", "/", "/")).toBeGreaterThan(-1);
    expect(at("--proc", "/proc")).toBeGreaterThan(at("--ro-bind", "/", "/"));
    expect(at("--tmpfs", "/tmp")).toBeGreaterThan(at("--ro-bind", "/", "/"));
    expect(at("--tmpfs", "/run")).toBeGreaterThan(at("--ro-bind", "/", "/"));
    const job = at("--bind", "/work/job-1", "/work/job-1");
    expect(job).toBeGreaterThan(at("--tmpfs", "/tmp"));
    expect(job).toBeGreaterThan(at("--tmpfs", "/run"));
    expect(opts.filter((o) => o === "--bind" || o === "--bind-try" || o === "--dev-bind")).toEqual(["--bind"]);
    expect(at("--chdir", "/work/job-1")).toBeGreaterThan(-1);
  });

  it("Linux: ~/.synap masked, the tools' programs bound back read-only, then the job's folder inside it", () => {
    const opts = bwrapArgv(["x"], hidden, BWRAP);
    const at = (flag: string, ...rest: string[]) => opts.findIndex((o, i) => o === flag && rest.every((r, j) => opts[i + 1 + j] === r));
    expect(at("--tmpfs", hidden.hide)).toBeGreaterThan(at("--ro-bind", "/", "/"));
    expect(at("--ro-bind", hidden.keep, hidden.keep)).toBeGreaterThan(at("--tmpfs", hidden.hide));
    expect(at("--bind", hidden.jobDir, hidden.jobDir)).toBeGreaterThan(at("--ro-bind", hidden.keep, hidden.keep));
  });

  it("the spec of a job hides this home's ~/.synap and keeps its tools' programs, when they exist", () => {
    const home = path.join(root, "home");
    expect(confineSpecFor("/j", home)).toEqual({ jobDir: "/j" });
    fs.mkdirSync(path.join(home, ".synap"), { recursive: true });
    expect(confineSpecFor("/j", home)).toEqual({ jobDir: "/j", hide: path.join(home, ".synap") });
    fs.mkdirSync(path.join(home, ".synap", "tools", "opt"), { recursive: true });
    expect(confineSpecFor("/j", home)).toEqual({ jobDir: "/j", hide: path.join(home, ".synap"), keep: path.join(home, ".synap", "tools", "opt") });
  });

  it("the spec also hides the files outside ~/.synap that hold an agent's key: Claude Code's settings and registry, and each MCP config agent_add wrote", () => {
    const home = path.join(root, "home-keys");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}");
    fs.writeFileSync(path.join(home, ".claude.json"), "{}");
    fs.writeFileSync(path.join(home, ".hermes", "config.yaml"), "k: v");
    hideFromReads(path.join(home, ".hermes", "config.yaml"), home);
    hideFromReads(path.join(home, ".hermes", "config.yaml"), home);
    // A recorded file that is gone is nothing to hide.
    hideFromReads(path.join(home, ".gone", "mcp.json"), home);
    const s = confineSpecFor("/j", home);
    expect(s.hideFiles).toEqual([path.join(home, ".claude", "settings.json"), path.join(home, ".claude.json"), path.join(home, ".hermes", "config.yaml")]);
    expect(sandboxExecArgv(["x"], s)).toEqual(expect.arrayContaining(["-D", `HIDE_FILE_0=${path.join(home, ".claude", "settings.json")}`]));
    expect(readSandboxProfile(s)).toContain('(deny file-read-data (literal (param "HIDE_FILE_2")))');
    const opts = bwrapArgv(["x"], s, BWRAP);
    const at = (flag: string, ...rest: string[]) => opts.findIndex((o, i) => o === flag && rest.every((r, j) => opts[i + 1 + j] === r));
    expect(at("--ro-bind", "/dev/null", path.join(home, ".hermes", "config.yaml"))).toBeGreaterThan(at("--ro-bind", "/", "/"));
  });

  it("a confined step's env is an allowlist (no key, no NODE_OPTIONS), and its temp is the job's own", () => {
    const env = confinedEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/a",
        LANG: "fr_FR.UTF-8",
        LC_ALL: "fr_FR.UTF-8",
        TERM: "xterm",
        USER: "a",
        SYNAP_JOB_DIR: "/work/job-1",
        TMPDIR: "/var/folders/x/T",
        SYNAP_API_KEY: "sk-live",
        GITHUB_TOKEN: "ghp_x",
        NODE_OPTIONS: "--require /evil.js",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
      },
      spec
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/a",
      LANG: "fr_FR.UTF-8",
      LC_ALL: "fr_FR.UTF-8",
      TERM: "xterm",
      USER: "a",
      SYNAP_JOB_DIR: "/work/job-1",
      TMPDIR: "/work/job-1/tmp",
      TMP: "/work/job-1/tmp",
      TEMP: "/work/job-1/tmp",
    });
  });
});

// ─── The probe ──────────────────────────────────────────────────────────────

const answer = (r: Partial<ProcessResult>): ProcessResult => ({ exitCode: 0, stdout: "", stderr: "", ...r });
const stats = (over: Partial<fs.Stats>) => ({ isFile: () => true, uid: 0, mode: 0o100755, ...over }) as fs.Stats;
const rootBwrap = (p: string) => {
  if (p === BWRAP) return stats({});
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};

/** The proof's own arguments, from the end of a wrapped argv: inside, outside, port. */
const proofArgs = (argv: string[]) => {
  const [inside, outside, port] = argv.slice(-3);
  return { inside: inside!, outside: outside!, port: Number(port) };
};

/** A sandbox that holds: the write in the folder lands, nothing else gets out. */
const holds = async (argv: string[]) => {
  if (argv.includes("-e")) fs.writeFileSync(path.join(proofArgs(argv).inside, "proof"), "x");
  return answer({});
};

describe("the bwrap this computer may use", () => {
  it("only a root-owned file in /usr/bin or /bin that no one else can write, never one on PATH", () => {
    expect(BWRAP_PATHS).toEqual(["/usr/bin/bwrap", "/bin/bwrap"]);
    expect(trustedBwrap(rootBwrap)).toEqual({ program: BWRAP });
    expect(trustedBwrap((p) => (p === "/bin/bwrap" ? stats({}) : rootBwrap("/nope")))).toEqual({ program: "/bin/bwrap" });
    expect(trustedBwrap(() => stats({ uid: 501 }))).toEqual({ error: expect.stringMatching(/not owned by root/) });
    expect(trustedBwrap(() => stats({ mode: 0o100775 }))).toEqual({ error: expect.stringMatching(/writable by others than root/) });
    expect(trustedBwrap(() => stats({ mode: 0o100757 }))).toEqual({ error: expect.stringMatching(/writable by others than root/) });
    expect(trustedBwrap(() => stats({ isFile: () => false }))).toEqual({ error: expect.stringMatching(/is not a file/) });
    expect(trustedBwrap(() => rootBwrap("/nope"))).toEqual({ error: expect.stringMatching(/bwrap \(bubblewrap\) is not installed/) });
  });
});

describe("what this computer can confine a read with", () => {
  it("a platform with no sandbox says none", async () => {
    const seen: string[][] = [];
    const p = await probeReadConfinement({ platform: "win32", run: async (a) => (seen.push(a), answer({})) });
    expect(p).toEqual({ kind: "none", detail: "no read-only sandbox for win32" });
    expect(seen).toEqual([]);
  });

  it("no trusted bwrap: none, and nothing is run (a bwrap on PATH is never tried)", async () => {
    const seen: string[][] = [];
    const p = await probeReadConfinement({ platform: "linux", stat: () => rootBwrap("/nope"), run: async (a) => (seen.push(a), answer({})) });
    expect(p.kind).toBe("none");
    expect(p.kind === "none" && p.detail).toMatch(/bwrap \(bubblewrap\) is not installed/);
    expect(seen).toEqual([]);
  });

  it("a sandbox that does not start (user namespaces refused): none, with what it said", async () => {
    const p = await probeReadConfinement({
      platform: "linux",
      stat: rootBwrap,
      run: async () => answer({ exitCode: 1, stderr: "bwrap: setting up uid map: Permission denied\n" }),
    });
    expect(p).toEqual({ kind: "none", detail: "bwrap did not start (exit 1): bwrap: setting up uid map: Permission denied" });
  });

  it("a sandbox that starts but lets a write out: none", async () => {
    const p = await probeReadConfinement({
      platform: "linux",
      stat: rootBwrap,
      run: async (argv) => {
        await holds(argv);
        fs.writeFileSync(path.join(proofArgs(argv).outside, "proof"), "x");
        return answer({});
      },
    });
    expect(p).toEqual({ kind: "none", detail: "bwrap started, but a write outside the job's folder reached this computer" });
  });

  it("a sandbox that starts but lets a connection out: none", async () => {
    const p = await probeReadConfinement({
      platform: "darwin",
      run: async (argv) => {
        await holds(argv);
        await new Promise<void>((resolve) => net.connect(proofArgs(argv).port, "127.0.0.1", () => resolve()).on("error", () => resolve()));
        await new Promise((r) => setTimeout(r, 50));
        return answer({});
      },
    });
    expect(p).toEqual({ kind: "none", detail: "sandbox-exec started, but a network connection got out" });
  });

  it("a sandbox that starts but whose write in its own folder does not land: none", async () => {
    const p = await probeReadConfinement({ platform: "darwin", run: async () => answer({}) });
    expect(p).toEqual({ kind: "none", detail: "sandbox-exec started, but a write in the job's folder did not land" });
  });

  it("a sandbox that holds: its kind and absolute program, after a real proof run of this Node under it", async () => {
    const seen: string[][] = [];
    const mac = await probeReadConfinement({ platform: "darwin", run: async (a) => (seen.push(a), holds(a)) });
    const linux = await probeReadConfinement({ platform: "linux", stat: rootBwrap, run: async (a) => (seen.push(a), holds(a)) });
    expect(mac).toEqual({ kind: "sandbox-exec", program: SANDBOX_EXEC });
    expect(linux).toEqual({ kind: "bwrap", program: BWRAP });
    expect(seen[0]![0]).toBe(SANDBOX_EXEC);
    expect(seen[1]![0]).toBe(BWRAP);
    for (const a of seen) expect(a.slice(-6, -3)).toEqual([process.execPath, "-e", expect.stringContaining("net.connect")]);
  });

  it("probed once per process; a none is tried again later (bwrap installed meanwhile)", async () => {
    let t = 0;
    let calls = 0;
    let next: ConfinementProbe = { kind: "none", detail: "no bwrap" };
    const get = cachedReadConfinement(async () => (calls++, next), () => t);
    expect((await get()).kind).toBe("none");
    expect((await get()).kind).toBe("none");
    expect(calls).toBe(1);
    next = { kind: "bwrap", program: BWRAP };
    t += PROBE_RETRY_MS;
    expect((await get()).kind).toBe("bwrap");
    t += 10 * PROBE_RETRY_MS;
    expect((await get()).kind).toBe("bwrap");
    expect(calls).toBe(2);
  });

  it("the lease's manifest says it, and stays a valid v1 manifest", async () => {
    const device = { manifest: async () => ({ manifestVersion: 1 as const, capabilities: ["serve.http"] }) };
    const m = await leaseManifest(device, async () => ({ kind: "none", detail: "no bwrap" }));
    expect(m).toEqual({ manifestVersion: 1, capabilities: ["serve.http"], readConfinement: "none" });
    expect(validateDeviceManifest(m)).toBeNull();
    expect(validateDeviceManifest({ ...m, readConfinement: "chroot" })).toBe("readConfinement");
    expect(await leaseManifest({ manifest: async () => undefined }, async () => ({ kind: "bwrap", program: BWRAP }))).toBeUndefined();
  });
});

// ─── A confined step's process group ─────────────────────────────────────────

describe.skipIf(process.platform === "win32")("a confined step's whole process group ends with it", () => {
  const leftBehind = (marker: string) => `(sleep 1; echo left > ${marker}) & sleep 5`;

  it("on a timeout, what it started in the background is ended too; without its own group it survives", async () => {
    const grouped = path.join(root, "grouped");
    const r = await runProcess(["/bin/sh", "-c", leftBehind(grouped)], { timeoutMs: 300, ownGroup: true });
    expect(r.timedOut).toBe(true);
    // Control: the same command without its own group leaves the background job running.
    const bare = path.join(root, "bare");
    const control = await runProcess(["/bin/sh", "-c", leftBehind(bare)], { timeoutMs: 300 });
    expect(control.timedOut).toBe(true);
    await new Promise((r) => setTimeout(r, 1800));
    expect(fs.existsSync(grouped)).toBe(false);
    expect(fs.existsSync(bare)).toBe(true);
  }, 10_000);

  it("when it exits, what it left running is ended", async () => {
    const marker = path.join(root, "after-exit");
    const r = await runProcess(["/bin/sh", "-c", `(sleep 1; echo left > ${marker}) >/dev/null 2>&1 & exit 0`], { ownGroup: true });
    expect(r.exitCode).toBe(0);
    await new Promise((r) => setTimeout(r, 1800));
    expect(fs.existsSync(marker)).toBe(false);
  }, 10_000);
});

// ─── The job loop ───────────────────────────────────────────────────────────

type Step = { program: string; args: string[] };

function manifest(steps: Step[], over: { effect?: "read" | "write"; bins?: Record<string, string> } = {}) {
  return {
    placement: { runsOn: ["computer"] },
    install: { [process.platform]: { steps: [], bins: over.bins ?? {} } },
    recipes: [
      {
        name: "sfx-search",
        description: "Search the local sound index.",
        params: { q: { type: "string", description: "What to look for." } },
        steps,
        gotchas: ["None."],
        ...(over.effect ? { effect: over.effect } : {}),
      },
    ],
  };
}

function job(m: Record<string, unknown>, effect?: "read"): LeasedHostJob {
  return {
    id: JOB_ID,
    kind: "verb",
    leaseId: "11111111-2222-4333-8444-555555555555",
    leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    heartbeatIntervalSeconds: 30,
    attempt: 1,
    queuedAt: new Date().toISOString(),
    installation: {
      id: "22222222-3333-4444-8555-666666666666",
      kind: "tool",
      capabilityKey: "media-sfx",
      capabilityVersion: "0.1.0",
      upstreamVersion: null,
      manifest: m,
      digests: {},
    },
    bindingId: null,
    skillId: null,
    spec: { op: "verb", capabilityKey: "media-sfx", recipe: "sfx-search", ...(effect ? { effect } : {}) },
    parameters: { q: "door" },
  };
}

interface Seen {
  finishes: Array<Omit<FinishBody, "leaseId">>;
  runs: Array<{ argv: string[]; env?: NodeJS.ProcessEnv; ownGroup?: boolean }>;
  probes: number;
  order: string[];
}

function runner(o: {
  confinement?: ConfinementProbe;
  run?: (argv: string[], opts: { env?: NodeJS.ProcessEnv; ownGroup?: boolean }) => Promise<ProcessResult>;
  workRoot?: string;
}) {
  const seen: Seen = { finishes: [], runs: [], probes: 0, order: [] };
  const hub: HostHub = {
    lease: async () => null,
    heartbeat: async (_j, phase) => {
      seen.order.push(`heartbeat:${phase}`);
      return { leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), stopRequested: false, logsRequested: false };
    },
    report: async () => ({}),
    finish: async (_j, body) => {
      seen.finishes.push(body);
      return {};
    },
    upload: async () => {
      throw new Error("no upload in these recipes");
    },
  };
  const deps: RunnerDeps = {
    hub,
    runtime: {} as ContainerRuntime,
    config: { installRoot: path.join(root, "installations"), minFreeDiskMb: 0 },
    log: () => {},
    workRoot: o.workRoot ?? path.join(root, "work"),
    heartbeatMs: 20,
    readConfinement: async () => {
      seen.probes++;
      return o.confinement ?? { kind: "none", detail: "bwrap (bubblewrap) is not installed on this computer" };
    },
    toolContext: () =>
      defaultContext({
        interactive: false,
        run: async (argv, opts) => {
          seen.runs.push({ argv, env: opts?.env, ownGroup: opts?.ownGroup });
          seen.order.push(`run:${path.basename(argv[0]!)}`);
          return (o.run ?? ((a, p) => runProcess(a, p)))(argv, opts ?? {});
        },
      }),
  };
  return { seen, deps };
}

const TOUCH: Step = { program: "sh", args: ["-c", "echo found > out-of-band.txt"] };

describe("a read job in the job loop", () => {
  it("is a read when the pod marks it, or when the approved recipe declares it", () => {
    expect(isReadJob(job(manifest([TOUCH]), "read"))).toBe(true);
    expect(isReadJob(job(manifest([TOUCH], { effect: "read" })))).toBe(true);
    expect(isReadJob(job(manifest([TOUCH], { effect: "write" })))).toBe(false);
    expect(isReadJob(job(manifest([TOUCH])))).toBe(false);
  });

  it("refused, never run, on a computer that cannot confine it; the finish says why and `none`", async () => {
    const { seen, deps } = runner({});
    const out = await runJob(job(manifest([TOUCH]), "read"), deps);
    expect(out?.status).toBe("failed");
    const bad = out?.steps?.find((s) => !s.ok);
    expect(bad?.name).toBe("confine");
    expect(bad?.detail).toMatch(/^refused: sfx-search is a read-only recipe, which runs only inside a sandbox, and this computer has none \(bwrap \(bubblewrap\) is not installed on this computer\)\. It was not run\.$/);
    expect(seen.runs).toEqual([]);
    expect(seen.order).not.toContain("heartbeat:running");
    expect(seen.finishes[0]!.readConfinement).toBe("none");
    expect(fs.existsSync(path.join(root, "work", `job-${JOB_ID}`))).toBe(false);
  });

  it("refused when the sandbox does not hold for this job: the recipe's program never runs", async () => {
    const { seen, deps } = runner({
      confinement: { kind: "bwrap", program: BWRAP },
      run: async () => answer({ exitCode: 1, stderr: "bwrap: Can't mount tmpfs on /newroot/tmp: Operation not permitted" }),
    });
    const out = await runJob(job(manifest([TOUCH]), "read"), deps);
    expect(out?.status).toBe("failed");
    expect(out?.steps?.find((s) => !s.ok)?.detail).toMatch(/^refused: the bwrap sandbox did not hold for this job, so sfx-search was not run: bwrap did not start \(exit 1\): bwrap: Can't mount tmpfs/);
    // Only the check ran: this Node's proof under bwrap, never the recipe's `sh -c …`.
    expect(seen.runs).toHaveLength(1);
    expect(seen.runs[0]!.argv.slice(-6, -4)).toEqual([process.execPath, "-e"]);
    // Nothing confined it: it was refused.
    expect(seen.finishes[0]!.readConfinement).toBe("none");
  });

  it("each step runs inside the probed sandbox program (never a bwrap found on PATH), in its own group, with only the allowlisted env and the job's own temp", async () => {
    // A `bwrap` first on the step's PATH (a tool's prerequisite folder) is never the one used.
    const shadow = path.join(root, "shadow");
    fs.mkdirSync(shadow);
    fs.writeFileSync(path.join(shadow, "bwrap"), "#!/bin/sh\nshift $#\nexec \"$@\"\n", { mode: 0o755 });
    const before = { PATH: process.env.PATH, planted: process.env.SYNAP_CONFINE_PLANTED_KEY };
    process.env.PATH = `${shadow}${path.delimiter}${process.env.PATH ?? ""}`;
    process.env.SYNAP_CONFINE_PLANTED_KEY = "sk-planted";
    try {
      const { seen, deps } = runner({ confinement: { kind: "bwrap", program: BWRAP }, run: holds });
      const two: Step[] = [TOUCH, { program: "sh", args: ["-c", "cat out-of-band.txt"] }];
      const out = await runJob(job(manifest(two), "read"), deps);
      expect(out?.status, JSON.stringify(out?.steps)).toBe("done");
      expect(seen.runs).toHaveLength(3); // the check, then both steps
      const jobDir = fs.realpathSync(path.join(root, "work")) + `/job-${JOB_ID}`;
      for (const [i, step] of two.entries()) {
        const { argv, env, ownGroup } = seen.runs[i + 1]!;
        expect(argv[0]).toBe(BWRAP);
        expect(argv.slice(argv.indexOf("--") + 1)).toEqual([step.program, ...step.args]);
        expect(argv.join(" ")).toContain(`--bind ${jobDir} ${jobDir}`);
        expect(ownGroup).toBe(true);
        expect(env?.TMPDIR).toBe(`${jobDir}/tmp`);
        expect(env?.SYNAP_JOB_DIR).toBe(path.join(root, "work", `job-${JOB_ID}`));
        expect(env).not.toHaveProperty("SYNAP_CONFINE_PLANTED_KEY");
        for (const k of Object.keys(env ?? {})) expect(k).toMatch(/^(PATH|HOME|LANG|TERM|USER|SYNAP_JOB_DIR|TMPDIR|TMP|TEMP|LC_.*)$/);
      }
      expect(seen.runs[0]!.argv[0]).toBe(BWRAP);
      // The steps run after RUNNING, as before.
      expect(seen.order.indexOf("heartbeat:running")).toBeLessThan(seen.order.lastIndexOf("run:bwrap"));
      expect(seen.finishes[0]!.readConfinement).toBe("bwrap");
    } finally {
      process.env.PATH = before.PATH;
      if (before.planted === undefined) delete process.env.SYNAP_CONFINE_PLANTED_KEY;
      else process.env.SYNAP_CONFINE_PLANTED_KEY = before.planted;
    }
  });

  it("a write job is unchanged: never probed, never wrapped, its env as before, nothing new in its finish", async () => {
    process.env.SYNAP_CONFINE_PLANTED_KEY = "sk-planted";
    try {
      const { seen, deps } = runner({ run: async () => answer({}) });
      const out = await runJob(job(manifest([TOUCH], { effect: "write" })), deps);
      expect(out?.status).toBe("done");
      expect(seen.probes).toBe(0);
      expect(seen.runs.map((r) => r.argv)).toEqual([["sh", "-c", "echo found > out-of-band.txt"]]);
      expect(seen.runs[0]!.ownGroup).toBeUndefined();
      expect(seen.runs[0]!.env?.SYNAP_CONFINE_PLANTED_KEY).toBe("sk-planted");
      expect(seen.finishes[0]).not.toHaveProperty("readConfinement");
    } finally {
      delete process.env.SYNAP_CONFINE_PLANTED_KEY;
    }
  });
});

// ─── The real sandbox, where this computer has one ──────────────────────────

const real = await probeReadConfinement({ run: runProcess, env: toolEnv() });
const required = process.env.SYNAP_REQUIRE_SANDBOX === "1";

describe.runIf(required)("CI asks for the real sandbox", () => {
  it("this computer can start it, and it holds", () => {
    expect(real, `SYNAP_REQUIRE_SANDBOX=1 but: ${real.kind === "none" ? real.detail : ""}`).not.toMatchObject({ kind: "none" });
  });
});

describe.skipIf(real.kind === "none")(`the real ${real.kind} sandbox on this computer`, () => {
  // Outside the job's folder AND outside /tmp (on Linux /tmp is a private tmpfs inside the
  // sandbox; the tests' HOME is under /tmp too): a folder in this checkout.
  let outside: string;
  beforeEach(() => {
    outside = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), ".confine-test-")));
  });
  afterEach(() => {
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const go = (m: Record<string, unknown>, read: boolean, workRoot?: string) => {
    const { seen, deps } = runner({ confinement: real, ...(workRoot ? { workRoot } : {}) });
    return runJob(job(m, read ? "read" : undefined), deps).then((out) => ({ out, seen }));
  };

  it("a read job writes and reads inside its own folder", async () => {
    const steps: Step[] = [
      // `> /dev/stderr` on macOS only: on Linux it opens /proc/self/fd/2, which Node's socketpair refuses (ENXIO) confined or not.
      { program: "sh", args: ["-c", `echo hit > out/result.txt && echo t > "$TMPDIR/t"${process.platform === "darwin" ? " && echo said > /dev/stderr" : ""} && cat out/result.txt`] },
    ];
    const { out } = await go(manifest(steps), true);
    expect(out?.status, JSON.stringify(out?.steps)).toBe("done");
  });

  it("a read job that writes outside its folder fails, and nothing is written; the same recipe as a write job writes", async () => {
    const target = path.join(outside, "planted.txt");
    const steps: Step[] = [{ program: "sh", args: ["-c", `echo planted > ${target}`] }];
    const read = await go(manifest(steps), true);
    expect(read.out?.status).toBe("failed");
    expect(read.out?.steps?.find((s) => !s.ok)?.detail).toMatch(/exited [1-9]/);
    expect(fs.existsSync(target)).toBe(false);
    // Control: unconfined, the same step writes (the test tells the two apart).
    const write = await go(manifest(steps), false);
    expect(write.out?.status, JSON.stringify(write.out?.steps)).toBe("done");
    expect(fs.readFileSync(target, "utf8")).toBe("planted\n");
  });

  it("a read job that tries the network fails; the same recipe as a write job connects", async () => {
    const server = net.createServer((c) => c.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      // No braces: a recipe's `{…}` is a placeholder.
      const js = `require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',(e)=>(console.error(e.code),process.exit(3)));setTimeout(()=>process.exit(4),5000)`;
      const m = manifest([{ program: "node", args: ["-e", js] }], { bins: { node: process.execPath } });
      const read = await go(m, true);
      expect(read.out?.status).toBe("failed");
      expect(read.out?.steps?.find((s) => !s.ok)?.detail).toMatch(/exited 3: (EPERM|ECONNREFUSED|ENETUNREACH|EACCES)/);
      const write = await go(m, false);
      expect(write.out?.status, JSON.stringify(write.out?.steps)).toBe("done");
    } finally {
      server.close();
    }
  }, 30_000);

  it("a read job cannot signal a process outside it (this test's own runner); the same recipe as a write job can", async () => {
    const steps: Step[] = [{ program: "sh", args: ["-c", `kill -0 ${process.pid}`] }];
    const read = await go(manifest(steps), true);
    expect(read.out?.status).toBe("failed");
    const write = await go(manifest(steps), false);
    expect(write.out?.status, JSON.stringify(write.out?.steps)).toBe("done");
  });

  it("a read job cannot read ~/.synap (keys, config) but reads the tools' programs and its own folder inside it; a write job reads it", async () => {
    // A home outside /tmp, laid out as on a computer: the job's folder inside ~/.synap/tools/work.
    const home = path.join(outside, "home");
    const opt = path.join(home, ".synap", "tools", "opt", "media-sfx");
    fs.mkdirSync(opt, { recursive: true });
    fs.mkdirSync(path.join(home, ".synap", "tools", "work"), { recursive: true });
    fs.writeFileSync(path.join(home, ".synap", "config.json"), "SEKRET");
    fs.writeFileSync(path.join(opt, "index.txt"), "tool-data");
    const config = path.join(home, ".synap", "config.json");
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      const workRoot = path.join(home, ".synap", "tools", "work");
      const readsOpt: Step[] = [{ program: "sh", args: ["-c", `cat ${path.join(opt, "index.txt")} && echo ok > out/r.txt && cat out/r.txt`] }];
      const ok = await go(manifest(readsOpt), true, workRoot);
      expect(ok.out?.status, JSON.stringify(ok.out?.steps)).toBe("done");
      const readsConfig: Step[] = [{ program: "sh", args: ["-c", `cat ${config}`] }];
      const read = await go(manifest(readsConfig), true, workRoot);
      expect(read.out?.status).toBe("failed");
      expect(JSON.stringify(read.out)).not.toContain("SEKRET");
      // Control: unconfined, the same step reads it.
      const write = await go(manifest(readsConfig), false, workRoot);
      expect(write.out?.status, JSON.stringify(write.out?.steps)).toBe("done");
    } finally {
      process.env.HOME = before;
    }
  });

  it("a read job cannot read the agent key files outside ~/.synap (Claude Code's settings, an MCP config agent_add wrote); a write job reads them", async () => {
    const home = path.join(outside, "home-keys");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    fs.mkdirSync(path.join(home, ".synap", "tools", "work"), { recursive: true });
    const settings = path.join(home, ".claude", "settings.json");
    const hermes = path.join(home, ".hermes", "config.yaml");
    fs.writeFileSync(settings, "SEKRET-SETTINGS");
    fs.writeFileSync(hermes, "SEKRET-MCP");
    hideFromReads(hermes, home);
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      const workRoot = path.join(home, ".synap", "tools", "work");
      for (const file of [settings, hermes]) {
        const reads: Step[] = [{ program: "sh", args: ["-c", `cat ${file} > out/r.txt && grep -q SEKRET out/r.txt`] }];
        const read = await go(manifest(reads), true, workRoot);
        expect(read.out?.status, `${file}: ${JSON.stringify(read.out?.steps)}`).toBe("failed");
        expect(JSON.stringify(read.out)).not.toContain("SEKRET");
        const write = await go(manifest(reads), false, workRoot);
        expect(write.out?.status, JSON.stringify(write.out?.steps)).toBe("done");
      }
    } finally {
      process.env.HOME = before;
    }
  });

  it.runIf(process.platform === "darwin")("macOS: a read job cannot start a launchd job (which would run outside the sandbox); a write job can", async () => {
    const label = `live.synap.confine-test.${process.pid}`;
    const marker = path.join(outside, "launchd.txt");
    const steps: Step[] = [{ program: "launchctl", args: ["submit", "-l", label, "--", "/usr/bin/touch", marker] }];
    try {
      const read = await go(manifest(steps), true);
      expect(read.out?.status).toBe("failed");
      // The step itself ran and was refused (not a recipe that never started).
      expect(read.out?.steps?.find((s) => !s.ok)?.name).toBe("1. launchctl");
      await new Promise((r) => setTimeout(r, 1500));
      expect(fs.existsSync(marker)).toBe(false);
      const write = await go(manifest(steps), false);
      expect(write.out?.status, JSON.stringify(write.out?.steps)).toBe("done");
      for (let i = 0; i < 30 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 200));
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      try {
        execFileSync("/bin/launchctl", ["remove", label], { stdio: "ignore" });
      } catch {
        // empty-ok: never submitted (the read job was refused it), nothing to remove.
      }
    }
  }, 30_000);
});
