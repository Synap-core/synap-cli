/**
 * A READ-ONLY recipe runs confined or not at all (backend#1442 runner
 * follow-up; founder 30 Nov 2026: "Run now, add the sandbox next").
 *
 *   - the profiles: macOS `sandbox-exec` denies network and every write but
 *     the job's folder; Linux `bwrap` unshares the network, binds `/`
 *     read-only and the job's folder as the ONLY writable bind;
 *   - the probe: a computer that cannot start the sandbox says `none`, why;
 *   - the job loop: a read job on a computer with `none`, or whose sandbox
 *     does not start, is REFUSED before anything is downloaded or run; a read
 *     job's every step is wrapped; a write job is untouched (never probed);
 *     the finish says `readConfinement`;
 *   - the real sandbox, where this computer has one (skipped cleanly where it
 *     has none; `SYNAP_REQUIRE_SANDBOX=1` turns the skip into a failure, so CI
 *     cannot pass over it silently): a read job's write outside its folder
 *     fails and a read job's network call fails, while the SAME recipe as a
 *     write job succeeds at both (the control: the test tells them apart).
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bwrapArgv,
  cachedReadConfinement,
  confinedEnv,
  PROBE_RETRY_MS,
  probeReadConfinement,
  READ_SANDBOX_PROFILE,
  SANDBOX_EXEC,
  sandboxExecArgv,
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

  it("macOS: sandbox-exec with the static profile, the job's folder passed as a parameter (never spliced)", () => {
    const argv = sandboxExecArgv(["/opt/bin/ffmpeg", "-i", "in/a.wav"], spec);
    expect(argv.slice(0, 5)).toEqual([SANDBOX_EXEC, "-D", "JOB_DIR=/work/job-1", "-p", READ_SANDBOX_PROFILE]);
    expect(argv.slice(5)).toEqual(["/opt/bin/ffmpeg", "-i", "in/a.wav"]);
    expect(READ_SANDBOX_PROFILE).not.toContain("/work/job-1");
    // Everything a program needs to start, minus the network and every write but the job's folder.
    expect(READ_SANDBOX_PROFILE).toMatch(/^\(version 1\)\n\(allow default\)\n\(deny network\*\)\n\(deny file-write\*\)\n/);
    expect(READ_SANDBOX_PROFILE).toContain('(subpath (param "JOB_DIR"))');
    expect(READ_SANDBOX_PROFILE).not.toMatch(/\(allow network/);
    // The only other writable paths are devices, each named exactly.
    const allowed = /\(allow file-write\*([\s\S]*?)\)\n$/.exec(READ_SANDBOX_PROFILE)![1]!;
    for (const line of allowed.split("\n").map((l) => l.trim()).filter(Boolean)) {
      expect(line).toMatch(/^\(subpath \(param "JOB_DIR"\)\)$|^\(literal "\/dev\/[a-z]+"\)$|^\(regex #"\^\/dev\/fd\/\[0-9\]\+\$"\)\)?$/);
    }
  });

  it("Linux: bwrap with no network, / read-only, private /tmp and /run, and the job's folder the only writable bind, bound last", () => {
    const argv = bwrapArgv(["ffmpeg", "-i", "x"], spec);
    expect(argv[0]).toBe("bwrap");
    expect(argv).toContain("--unshare-net");
    expect(argv).toContain("--die-with-parent");
    const sep = argv.indexOf("--");
    expect(argv.slice(sep + 1)).toEqual(["ffmpeg", "-i", "x"]);
    const opts = argv.slice(1, sep);
    const at = (flag: string, ...rest: string[]) =>
      opts.findIndex((o, i) => o === flag && rest.every((r, j) => opts[i + 1 + j] === r));
    expect(at("--ro-bind", "/", "/")).toBeGreaterThan(-1);
    expect(at("--tmpfs", "/tmp")).toBeGreaterThan(at("--ro-bind", "/", "/"));
    expect(at("--tmpfs", "/run")).toBeGreaterThan(at("--ro-bind", "/", "/"));
    // Later mounts sit on top: the job's folder comes after every mask, even one under /tmp.
    const job = at("--bind", "/work/job-1", "/work/job-1");
    expect(job).toBeGreaterThan(at("--tmpfs", "/tmp"));
    expect(job).toBeGreaterThan(at("--tmpfs", "/run"));
    // No other writable bind of the host's files.
    expect(opts.filter((o) => o === "--bind" || o === "--bind-try" || o === "--dev-bind")).toEqual(["--bind"]);
    expect(at("--chdir", "/work/job-1")).toBeGreaterThan(-1);
  });

  it("a confined step's temp is the job's own", () => {
    const env = confinedEnv({ PATH: "/usr/bin", TMPDIR: "/var/folders/x/T" }, spec);
    expect(env).toEqual({ PATH: "/usr/bin", TMPDIR: "/work/job-1/tmp", TMP: "/work/job-1/tmp", TEMP: "/work/job-1/tmp" });
  });
});

// ─── The probe ──────────────────────────────────────────────────────────────

const answer = (r: Partial<ProcessResult>): ProcessResult => ({ exitCode: 0, stdout: "", stderr: "", ...r });

describe("what this computer can confine a read with", () => {
  it("a platform with no sandbox says none", async () => {
    const seen: string[][] = [];
    const p = await probeReadConfinement({ platform: "win32", run: async (a) => (seen.push(a), answer({})) });
    expect(p).toEqual({ kind: "none", detail: "no read-only sandbox for win32" });
    expect(seen).toEqual([]);
  });

  it("no bwrap installed: none, and the reason names it", async () => {
    const p = await probeReadConfinement({
      platform: "linux",
      run: async () => answer({ exitCode: null, error: "bwrap is not installed on this computer" }),
    });
    expect(p.kind).toBe("none");
    expect(p.detail).toMatch(/bwrap \(bubblewrap\) is not installed/);
  });

  it("a sandbox that does not start (user namespaces refused): none, with what it said", async () => {
    const p = await probeReadConfinement({
      platform: "linux",
      run: async () => answer({ exitCode: 1, stderr: "bwrap: setting up uid map: Permission denied\n" }),
    });
    expect(p).toEqual({ kind: "none", detail: "bwrap did not start (exit 1): bwrap: setting up uid map: Permission denied" });
  });

  it("a sandbox that starts: its name, after a real trial run of a no-op under it", async () => {
    const seen: string[][] = [];
    const mac = await probeReadConfinement({ platform: "darwin", run: async (a) => (seen.push(a), answer({})) });
    const linux = await probeReadConfinement({ platform: "linux", run: async (a) => (seen.push(a), answer({})) });
    expect(mac).toEqual({ kind: "sandbox-exec" });
    expect(linux).toEqual({ kind: "bwrap" });
    expect(seen[0]![0]).toBe(SANDBOX_EXEC);
    expect(seen[1]![0]).toBe("bwrap");
    for (const a of seen) expect(a.slice(-3)).toEqual(["/bin/sh", "-c", "exit 0"]);
  });

  it("probed once per process; a none is tried again later (bwrap installed meanwhile)", async () => {
    let t = 0;
    let calls = 0;
    let next: ConfinementProbe = { kind: "none", detail: "no bwrap" };
    const get = cachedReadConfinement(async () => (calls++, next), () => t);
    expect((await get()).kind).toBe("none");
    expect((await get()).kind).toBe("none");
    expect(calls).toBe(1);
    next = { kind: "bwrap" };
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
    expect(await leaseManifest({ manifest: async () => undefined }, async () => ({ kind: "bwrap" }))).toBeUndefined();
  });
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
  runs: Array<{ argv: string[]; env?: NodeJS.ProcessEnv }>;
  probes: number;
  order: string[];
}

function runner(o: { confinement?: ConfinementProbe; run?: (argv: string[], opts: { env?: NodeJS.ProcessEnv }) => Promise<ProcessResult> }) {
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
    workRoot: path.join(root, "work"),
    heartbeatMs: 20,
    readConfinement: async () => {
      seen.probes++;
      return o.confinement ?? { kind: "none", detail: "bwrap (bubblewrap) is not installed on this computer" };
    },
    toolContext: () =>
      defaultContext({
        interactive: false,
        run: async (argv, opts) => {
          seen.runs.push({ argv, env: opts?.env });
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

  it("refused when the sandbox does not start for this job: the recipe's program never runs", async () => {
    const { seen, deps } = runner({
      confinement: { kind: "bwrap" },
      run: async () => answer({ exitCode: 1, stderr: "bwrap: Can't mount tmpfs on /newroot/tmp: Operation not permitted" }),
    });
    const out = await runJob(job(manifest([TOUCH]), "read"), deps);
    expect(out?.status).toBe("failed");
    expect(out?.steps?.find((s) => !s.ok)?.detail).toMatch(/^refused: the bwrap sandbox did not start for this job, so sfx-search was not run: bwrap did not start \(exit 1\): bwrap: Can't mount tmpfs/);
    // Only the start check ran: a no-op under bwrap, never the recipe's `sh -c …`.
    expect(seen.runs.map((r) => r.argv.slice(-3))).toEqual([["/bin/sh", "-c", "exit 0"]]);
    // Nothing confined it: it was refused.
    expect(seen.finishes[0]!.readConfinement).toBe("none");
  });

  it("each step runs inside the sandbox, with the job's own temp; the finish says how it was confined", async () => {
    const { seen, deps } = runner({ confinement: { kind: "bwrap" }, run: async () => answer({}) });
    const two: Step[] = [TOUCH, { program: "sh", args: ["-c", "cat out-of-band.txt"] }];
    const out = await runJob(job(manifest(two), "read"), deps);
    expect(out?.status, JSON.stringify(out?.steps)).toBe("done");
    expect(seen.runs).toHaveLength(3); // the start check, then both steps
    const jobDir = fs.realpathSync(path.join(root, "work")) + `/job-${JOB_ID}`;
    for (const [i, step] of two.entries()) {
      const { argv, env } = seen.runs[i + 1]!;
      expect(argv[0]).toBe("bwrap");
      expect(argv.slice(argv.indexOf("--") + 1)).toEqual([step.program, ...step.args]);
      expect(argv.join(" ")).toContain(`--bind ${jobDir} ${jobDir}`);
      expect(env?.TMPDIR).toBe(`${jobDir}/tmp`);
    }
    // The steps run after RUNNING, as before.
    expect(seen.order.indexOf("heartbeat:running")).toBeLessThan(seen.order.lastIndexOf("run:bwrap"));
    expect(out?.readConfinement).toBe("bwrap");
    expect(seen.finishes[0]!.readConfinement).toBe("bwrap");
  });

  it("a write job is unchanged: never probed, never wrapped, nothing new in its finish", async () => {
    const { seen, deps } = runner({ run: async () => answer({}) });
    const out = await runJob(job(manifest([TOUCH], { effect: "write" })), deps);
    expect(out?.status).toBe("done");
    expect(seen.probes).toBe(0);
    expect(seen.runs.map((r) => r.argv)).toEqual([["sh", "-c", "echo found > out-of-band.txt"]]);
    expect(seen.finishes[0]).not.toHaveProperty("readConfinement");
  });
});

// ─── The real sandbox, where this computer has one ──────────────────────────

const real = await probeReadConfinement({ run: runProcess, env: toolEnv() });
const required = process.env.SYNAP_REQUIRE_SANDBOX === "1";

describe.runIf(required)("CI asks for the real sandbox", () => {
  it("this computer can start it", () => {
    expect(real, `SYNAP_REQUIRE_SANDBOX=1 but: ${real.detail}`).not.toMatchObject({ kind: "none" });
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

  const go = (m: Record<string, unknown>, read: boolean) => {
    const { seen, deps } = runner({ confinement: real });
    return runJob(job(m, read ? "read" : undefined), deps).then((out) => ({ out, seen }));
  };

  it("a read job writes and reads inside its own folder", async () => {
    const steps: Step[] = [
      { program: "sh", args: ["-c", 'echo hit > out/result.txt && echo t > "$TMPDIR/t" && cat out/result.txt'] },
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
});
