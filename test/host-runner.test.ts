/**
 * The host runner (`synap worker`, plan 64072312 U11; one installer, f75fbb48): the compose writer's
 * refusals, the job loop's start order, cleanup on every failure path, a lost
 * or expired lease that is never reported, logs only on request and masked,
 * provider ops. All with fakes (no Docker, no pod); the real engine is
 * dogfooded on the devbox (U14).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComposeRefusal,
  composeDocument,
  planInstallation,
  projectName,
  writeInstallation,
  type ComposeContext,
  type ContainerRuntime,
  type ContainerState,
  type InstallationPlan,
} from "../src/lib/host/compose.js";
import { runJob, serveHost, takeHostLock, type RunnerDeps } from "../src/lib/host/lease.js";
import type { ProcessResult } from "../src/lib/host/tool.js";
import { defaultContext, type RunContext } from "../src/lib/host/tool-run.js";
import { maskSecrets, toHostLog } from "../src/lib/host/logs.js";
import { isTailnetIPv4, listenPortFor, parseProviderOp, planProviderOp, ProviderOpRefusal } from "../src/lib/host/provider-ops.js";
import {
  createHostHub,
  fitStepName,
  HOST_LOG_CAP,
  HOST_STEP_NAME_MAX,
  HostDoorClosedError,
  HostLeaseLostError,
  HostRequestRefusedError,
  installationKind,
  RUNNER_ID,
  type FinishBody,
  type HeartbeatAnswer,
  type HostHub,
  type LeasedHostJob,
  type ReportBody,
} from "../src/lib/host/wire.js";

/** The catalog, as the loader reads it: media-ffmpeg only (no network in a test). */
const catalogReads = vi.hoisted(() => [] as string[]);
vi.mock("../src/lib/host/tool-manifest.js", async () => {
  const { readComputerManifest } = await import("../src/lib/host/tool.js");
  return {
    loadComputerManifest: async (slug: string) => {
      catalogReads.push(slug);
      if (slug !== "media-ffmpeg") return { error: `no manifest for ${slug}` };
      const m = readComputerManifest(
        {
          key: "media-ffmpeg",
          name: "ffmpeg",
          placement: { runsOn: ["computer"] },
          install: { darwin: { steps: [{ kind: "brew", package: "ffmpeg-full" }] } },
          verify: { timeoutSec: 30, darwin: { command: ["ffmpeg", "-version"], expect: { exitCode: 0 } } },
        },
        "media-ffmpeg"
      );
      return "error" in m ? m : { manifest: m, source: "the catalog" };
    },
  };
});

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const INST = "0f0e0d0c-0b0a-4908-8706-050403020100";
const BIND = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
const KEY = "synap_live_THE_COMPUTERS_OWN_KEY_0123456789";

function manifest(over: Record<string, unknown> = {}, extraServices: unknown[] = []) {
  return {
    services: [
      {
        id: "render",
        image: `synap-hyperframes-render@${D1}`,
        limits: { cpus: 4, memoryMb: 6144, diskMb: 20000 },
        env: { HYPERFRAMES_NO_TELEMETRY: "1" },
        volumes: [{ name: "work", path: "/work" }],
      },
      {
        id: "studio",
        image: `synap-hyperframes-studio:0.9.12@${D2}`,
        ports: [{ container: 3045, host: 41001 }],
        health: { http: "/", port: 3045 },
        limits: { cpus: 2, memoryMb: 3072, diskMb: 1024 },
        ...over,
      },
      ...extraServices,
    ],
  };
}

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "synap-host-test-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const ctx = (over: Partial<ComposeContext> = {}): ComposeContext => ({
  installationId: INST,
  installRoot: path.join(root, "installations"),
  digests: { render: D1, studio: D2 },
  user: "1001:1001",
  ...over,
});

function refusal(m: unknown, c: ComposeContext = ctx()): string[] {
  try {
    planInstallation(m, c);
  } catch (err) {
    expect(err).toBeInstanceOf(ComposeRefusal);
    return (err as ComposeRefusal).problems;
  }
  throw new Error("the manifest was accepted");
}

// ── the compose writer ───────────────────────────────────────────────────────

describe("compose writer", () => {
  it("writes the approved manifest as a hardened compose file: digests, 127.0.0.1 ports, limits, no outbound NAT", () => {
    const plan = planInstallation(manifest(), ctx());
    expect(plan.project).toBe(projectName(INST));
    const doc = composeDocument(plan, { user: "1001:1001" }) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
    };
    const studio = doc.services.studio;
    expect(studio.image).toBe(`synap-hyperframes-studio:0.9.12@${D2}`);
    expect(studio.ports).toEqual(["127.0.0.1:41001:3045/tcp"]);
    expect(studio.user).toBe("1001:1001");
    expect(studio.cap_drop).toEqual(["ALL"]);
    expect(studio.security_opt).toEqual(["no-new-privileges:true"]);
    expect(studio.read_only).toBe(true);
    expect(studio.mem_limit).toBe("3072m");
    expect(studio.cpus).toBe(2);
    expect(studio).not.toHaveProperty("privileged");
    expect(studio).not.toHaveProperty("network_mode");
    expect(studio.networks).toEqual(["installation"]);
    expect(doc.networks.installation.driver_opts).toEqual({ "com.docker.network.bridge.enable_ip_masquerade": "false" });
    const vols = doc.services.render.volumes as Array<{ source: string; target: string }>;
    for (const v of vols) expect(v.source.startsWith(path.join(root, "installations", INST) + path.sep)).toBe(true);
    expect(vols.map((v) => v.target)).toEqual(["/tmp", "/work"]);
  });

  it("refuses privileged mode", () => {
    expect(refusal(manifest({ privileged: true })).join("\n")).toMatch(/services\.1: "privileged": privileged mode is never allowed/);
  });

  it("refuses host networking, however it is spelled", () => {
    expect(refusal(manifest({ network_mode: "host" })).join("\n")).toMatch(/"network_mode": host networking is never allowed/);
    expect(refusal(manifest({ networks: ["host"] })).join("\n")).toMatch(/"networks": a service cannot choose its network/);
    expect(refusal(manifest({ ports: [{ container: 3045, host: 41001, bind: "0.0.0.0" }], health: undefined })).join("\n")).toMatch(
      /binds 0\.0\.0\.0; a port binds 127\.0\.0\.1 only/
    );
  });

  it("refuses host paths outside the installation folder", () => {
    const p1 = refusal(manifest({ volumes: ["/etc:/etc"] })).join("\n");
    expect(p1).toMatch(/"\/etc:\/etc" is a host path mount/);
    const p2 = refusal(manifest({ volumes: [{ name: "data", path: "/data", source: "/var/lib/docker" }] })).join("\n");
    expect(p2).toMatch(/"source" names a host path/);
    const p3 = refusal(manifest({ volumes: [{ name: "../../etc", path: "/data" }] })).join("\n");
    expect(p3).toMatch(/the volume name "\.\.\/\.\.\/etc" is not a slug/);
    const p4 = refusal(manifest({ volumes: [{ name: "data", path: "/etc" }] })).join("\n");
    expect(p4).toMatch(/a volume may not cover \/etc/);
  });

  it("refuses a planted symlink that would point a volume outside the installation folder", () => {
    const plan = planInstallation(manifest(), ctx());
    fs.mkdirSync(path.join(plan.dir, "volumes"), { recursive: true });
    fs.symlinkSync("/etc", path.join(plan.dir, "volumes", "work"));
    expect(() => writeInstallation(plan, { user: "1001:1001" })).toThrow(/not a plain folder/);
  });

  it("refuses any image not pinned by digest, or not pinned to the consented digest", () => {
    expect(refusal(manifest({ image: "synap-hyperframes-studio:0.9.12" })).join("\n")).toMatch(/is not pinned by digest/);
    expect(refusal(manifest({ image: "synap-hyperframes-studio:latest" })).join("\n")).toMatch(/is not pinned by digest/);
    expect(refusal(manifest({ image: `synap-hyperframes-studio@${D1}` })).join("\n")).toMatch(/is not the consented sha256:b{64}/);
    expect(refusal(manifest(), ctx({ digests: { render: D1 } })).join("\n")).toMatch(/studio: no consented digest/);
  });

  it("refuses declared egress unless the operator allowed it, and keys a manifest may not carry", () => {
    expect(refusal(manifest({ egress: ["fonts.googleapis.com"] })).join("\n")).toMatch(/cannot enforce an egress allow-list/);
    expect(() => planInstallation(manifest({ egress: ["api.example.com"] }), ctx({ allowDeclaredEgress: true }))).not.toThrow();
    const p = refusal(manifest({ cap_add: ["NET_ADMIN"], command: ["sh"], user: "0:0", devices: ["/dev/sda"] })).join("\n");
    for (const k of ["cap_add", "command", "user", "devices"]) expect(p).toContain(`"${k}"`);
  });

  it("reports every problem at once", () => {
    expect(refusal(manifest({ privileged: true, network_mode: "host", image: "x:latest" })).length).toBeGreaterThanOrEqual(3);
  });
});

// ── the job loop ─────────────────────────────────────────────────────────────

interface Calls {
  order: string[];
  reports: ReportBody[];
  finishes: Array<Omit<FinishBody, "leaseId">>;
}

function fakeHub(calls: Calls, opts: { heartbeat?: (n: number, phase: string) => Partial<HeartbeatAnswer> | Error } = {}): HostHub {
  let n = 0;
  return {
    async lease() {
      return null;
    },
    async heartbeat(job, phase) {
      n += 1;
      calls.order.push(`heartbeat:${phase}`);
      const r = opts.heartbeat?.(n, phase) ?? {};
      if (r instanceof Error) throw r;
      return { leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), stopRequested: false, logsRequested: false, ...r };
    },
    async report(_job, body) {
      calls.order.push("report");
      calls.reports.push(body as ReportBody);
      return {};
    },
    async finish(_job, body) {
      calls.order.push("finish");
      calls.finishes.push(body);
      return {};
    },
    async upload() {
      throw new Error("no upload in these jobs");
    },
  };
}

interface FakeRuntime extends ContainerRuntime {
  downs: string[];
  ups: number;
}

function fakeRuntime(calls: Calls, opts: { present?: boolean; pullFails?: boolean; upFails?: boolean; state?: () => string; logs?: string } = {}): FakeRuntime {
  const rt: FakeRuntime = {
    downs: [],
    ups: 0,
    async imagePresent() {
      return opts.present ?? false;
    },
    async pull(ref) {
      calls.order.push(`pull:${ref.split("@")[0]}`);
      if (opts.pullFails) throw new Error("manifest unknown");
    },
    async up(plan: InstallationPlan) {
      calls.order.push("up");
      rt.ups += 1;
      if (opts.upFails) throw new Error("port is already allocated");
      expect(fs.existsSync(plan.composeFile)).toBe(true);
    },
    async down(project) {
      calls.order.push("down");
      rt.downs.push(project);
    },
    async ps(project): Promise<ContainerState[]> {
      const state = opts.state?.() ?? "running";
      return project.startsWith("synap-b")
        ? [{ service: "proxy", state, exitCode: null }]
        : [
            { service: "render", state, exitCode: null },
            { service: "studio", state, exitCode: null },
          ];
    },
    async logs() {
      return opts.logs ?? "studio | listening on 3045\n";
    },
    async projects() {
      return [];
    },
  };
  return rt;
}

function job(over: Partial<LeasedHostJob> = {}): LeasedHostJob {
  return {
    id: "99999999-8888-4777-8666-555555555555",
    kind: "install",
    leaseId: "11111111-2222-4333-8444-555555555555",
    leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    heartbeatIntervalSeconds: 30,
    attempt: 1,
    queuedAt: new Date().toISOString(),
    installation: {
      id: INST,
      capabilityKey: "hyperframes",
      capabilityVersion: "0.1.0",
      upstreamVersion: "0.9.12",
      manifest: manifest(),
      digests: { render: D1, studio: D2 },
    },
    bindingId: null,
    skillId: null,
    spec: {},
    parameters: {},
    ...over,
  };
}

const okFetch = async () => new Response("ok", { status: 200 });

function deps(calls: Calls, runtime: ContainerRuntime, hub: HostHub, over: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    hub,
    runtime,
    config: { installRoot: path.join(root, "installations"), user: "1001:1001", minFreeDiskMb: 1024 },
    log: () => {},
    fetchImpl: okFetch,
    freeDiskMb: () => 100_000,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    healthIntervalMs: 1,
    clocks: { healthMs: 200, startMs: 1000, pullMs: 1000 },
    secrets: [KEY],
    ...over,
  };
}

const newCalls = (): Calls => ({ order: [], reports: [], finishes: [] });
const instDir = () => path.join(root, "installations", INST);

describe("runJob: install", () => {
  it("pulls by digest in setup, starts only after a running heartbeat, reports health, finishes done", async () => {
    const calls = newCalls();
    const rt = fakeRuntime(calls);
    const out = await runJob(job(), deps(calls, rt, fakeHub(calls)));
    expect(out?.status).toBe("done");
    expect(calls.order).toEqual([
      "heartbeat:setup",
      "pull:synap-hyperframes-render",
      "pull:synap-hyperframes-studio:0.9.12",
      "heartbeat:running",
      "up",
      "report",
      "finish",
    ]);
    const health = calls.reports[0].health!;
    expect(Object.keys(health.services).sort()).toEqual(["render", "studio"]);
    expect(Object.values(health.services).every((s) => s.healthy)).toBe(true);
    expect(health.ports).toEqual([{ service: "studio", port: 41001, host: "127.0.0.1" }]);
    expect(health.versions).toEqual({ render: { digest: D1 }, studio: { digest: D2 } });
    expect(calls.reports[0].log).toBeUndefined(); // no log unless a person asked
    expect(fs.existsSync(path.join(instDir(), "compose.yaml"))).toBe(true);
  });

  it("keeps no pod key in its state files", async () => {
    const calls = newCalls();
    await runJob(job(), deps(calls, fakeRuntime(calls), fakeHub(calls)));
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const files = walk(path.join(root, "installations"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(fs.readFileSync(f, "utf8")).not.toContain(KEY);
    const doc = YAML.parse(fs.readFileSync(path.join(instDir(), "compose.yaml"), "utf8"));
    expect(JSON.stringify(doc)).not.toMatch(/synap_|apiKey|Authorization/i);
  });

  it("sends a masked log only after a heartbeat asked for one", async () => {
    const calls = newCalls();
    const rt = fakeRuntime(calls, { logs: `studio | Authorization: Bearer abcdefghijklmnop\nstudio | key=${KEY}\n` });
    await runJob(job(), deps(calls, rt, fakeHub(calls, { heartbeat: () => ({ logsRequested: true }) })));
    const log = calls.reports[0].log!;
    expect(log.head).toContain("Bearer ***");
    expect(log.head).not.toContain(KEY);
    expect(log.head).not.toContain("abcdefghijklmnop");
  });
});

describe("runJob: cleanup runs on every failure path", () => {
  const cases: Array<{
    name: string;
    job?: Partial<LeasedHostJob>;
    rt?: Parameters<typeof fakeRuntime>[1];
    hub?: Parameters<typeof fakeHub>[1];
    over?: Partial<RunnerDeps>;
    status: FinishBody["status"];
    started: boolean;
  }> = [
    {
      name: "the manifest is refused",
      job: { installation: { ...job().installation, manifest: manifest({ privileged: true }) } },
      status: "failed",
      started: false,
    },
    { name: "the disk is short", over: { freeDiskMb: () => 2000 }, status: "failed", started: false },
    { name: "an image does not pull", rt: { present: false, pullFails: true }, status: "failed", started: false },
    { name: "the containers do not start", rt: { upFails: true }, status: "failed", started: true },
    { name: "a service never gets healthy", rt: { state: () => "restarting" }, status: "timeout", started: true },
    {
      name: "a person asks to stop",
      hub: { heartbeat: (n) => (n >= 2 ? { stopRequested: true } : {}) },
      status: "stopped",
      started: false,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: nothing of the installation is left, the finish says what was removed`, async () => {
      const calls = newCalls();
      const rt = fakeRuntime(calls, { present: true, ...c.rt });
      const out = await runJob(job(c.job), deps(calls, rt, fakeHub(calls, c.hub), c.over));
      expect(out?.status).toBe(c.status);
      expect(calls.order.at(-1)).toBe("finish");
      expect(calls.order).not.toContain("report");
      expect(fs.existsSync(instDir())).toBe(false);
      if (c.started) {
        expect(rt.downs).toEqual([projectName(INST)]);
        expect(out?.cleanedUp).toContain(`containers and network of ${projectName(INST)}`);
      } else {
        expect(rt.ups).toBe(0);
      }
      expect(out?.steps?.some((s) => !s.ok)).toBe(true);
    });
  }

  it("the runner stopping mid-job: cleaned up, finished infra", async () => {
    const calls = newCalls();
    const stop = new AbortController();
    const rt = fakeRuntime(calls, { present: true, state: () => (stop.abort(), "restarting") });
    const out = await runJob(job(), deps(calls, rt, fakeHub(calls), { signal: stop.signal }));
    expect(out?.status).toBe("infra");
    expect(out?.infraReason).toMatch(/stopped mid-job/);
    expect(rt.downs).toEqual([projectName(INST)]);
    expect(fs.existsSync(instDir())).toBe(false);
  });
});

describe("runJob: a lease that is lost or expires mid-job is never reported", () => {
  it("409 on a heartbeat during the health wait: cleaned up, no report, no finish", async () => {
    const calls = newCalls();
    const rt = fakeRuntime(calls, { present: true, state: () => "starting" });
    const out = await runJob(
      job(),
      deps(calls, rt, fakeHub(calls, { heartbeat: (n) => (n >= 3 ? new HostLeaseLostError("j", 409) : {}) }), { heartbeatMs: 10, clocks: { healthMs: 2000 } })
    );
    expect(out).toBeNull();
    expect(calls.order).not.toContain("report");
    expect(calls.order).not.toContain("finish");
    expect(rt.downs).toEqual([projectName(INST)]);
    expect(fs.existsSync(instDir())).toBe(false);
  });

  it("the lease runs out unrenewed (heartbeats failing) before the report: cleaned up, no report, no finish", async () => {
    const calls = newCalls();
    let t = Date.now();
    const rt = fakeRuntime(calls, { present: true });
    const out = await runJob(
      job({ leaseExpiresAt: new Date(t + 60_000).toISOString() }),
      deps(calls, rt, fakeHub(calls, { heartbeat: (n) => (n >= 2 ? new Error("ECONNRESET") : { leaseExpiresAt: new Date(t + 60_000).toISOString() }) }), {
        now: () => t,
        // Each health wait moves the clock 2 minutes: the lease (60 s) expires while the services settle.
        sleep: async () => {
          t += 120_000;
        },
        fetchImpl: async () => new Response("", { status: 503 }),
        clocks: { healthMs: 300_000 },
      })
    );
    expect(out).toBeNull();
    expect(calls.order).not.toContain("report");
    expect(calls.order).not.toContain("finish");
    expect(fs.existsSync(instDir())).toBe(false);
  });

  it("the lease is already gone at the first heartbeat: nothing is started", async () => {
    const calls = newCalls();
    const rt = fakeRuntime(calls);
    const out = await runJob(job(), deps(calls, rt, fakeHub(calls, { heartbeat: () => new HostLeaseLostError("j", 404) })));
    expect(out).toBeNull();
    expect(calls.order).toEqual(["heartbeat:setup"]);
    expect(fs.existsSync(instDir())).toBe(false);
  });
});

describe("runJob: update, remove, verb", () => {
  async function installed(calls: Calls) {
    await runJob(job(), deps(calls, fakeRuntime(calls, { present: true }), fakeHub(calls)));
    return fs.readFileSync(path.join(instDir(), "compose.yaml"), "utf8");
  }

  it("an update whose new version is not healthy rolls back to the previous compose and fails", async () => {
    const before = await installed(newCalls());
    const calls = newCalls();
    const D3 = `sha256:${"c".repeat(64)}`;
    const next = manifest({ image: `synap-hyperframes-studio:0.9.13@${D3}` });
    const rt = fakeRuntime(calls, { present: true });
    const out = await runJob(
      job({ kind: "update", installation: { ...job().installation, manifest: next, digests: { render: D1, studio: D3 } } }),
      deps(calls, rt, fakeHub(calls), { fetchImpl: async () => new Response("", { status: 500 }) })
    );
    expect(out?.status).toBe("failed");
    expect(fs.readFileSync(path.join(instDir(), "compose.yaml"), "utf8")).toBe(before);
    expect(rt.ups).toBe(2); // the new version, then the rollback
    expect(out?.steps?.map((s) => s.name)).toContain("roll back to the previous version");
    expect(rt.downs).toEqual([]); // the old version keeps running
  });

  it("a remove stops everything and keeps the data folder unless told otherwise", async () => {
    await installed(newCalls());
    const calls = newCalls();
    const rt = fakeRuntime(calls);
    const out = await runJob(job({ kind: "remove" }), deps(calls, rt, fakeHub(calls)));
    expect(out?.status).toBe("done");
    expect(rt.downs).toEqual([projectName(INST)]);
    expect(fs.existsSync(path.join(instDir(), "compose.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(instDir(), "volumes", "work"))).toBe(true);
    expect(fs.existsSync(path.join(instDir(), "scratch"))).toBe(false);

    const calls2 = newCalls();
    await runJob(job({ kind: "remove", spec: { keepData: false } }), deps(calls2, fakeRuntime(calls2), fakeHub(calls2)));
    expect(fs.existsSync(instDir())).toBe(false);
  });

  it("a hosted verb whose recipe the approved manifest does not declare is answered failed with the reason (recipes: host-recipe-run.test.ts)", async () => {
    const calls = newCalls();
    const out = await runJob(job({ kind: "verb" }), deps(calls, fakeRuntime(calls), fakeHub(calls)));
    expect(out?.status).toBe("failed");
    expect(out?.steps?.[0].detail).toMatch(/declares no recipe/);
    expect(calls.order).not.toContain("heartbeat:running");
  });

  it("serve --once leases at most one job", async () => {
    const calls = newCalls();
    let leases = 0;
    const hub = { ...fakeHub(calls), lease: async () => (leases++ === 0 ? job({ kind: "verb" }) : null) };
    await serveHost(deps(calls, fakeRuntime(calls), hub), { idleMs: 1, errorWaitMs: 1, once: true });
    expect(leases).toBe(1);
    expect(calls.finishes).toHaveLength(1);
  });
});

// ── provider ops ─────────────────────────────────────────────────────────────

describe("provider ops", () => {
  const TS = "100.64.0.5";
  const proxyManifest = {
    services: [{ id: "proxy", image: `synap-tailnet-proxy@${D1}`, limits: { cpus: 0.5, memoryMb: 128, diskMb: 256 } }],
  };
  const opJob = (op: string, input: Record<string, unknown> = {}) =>
    job({
      kind: "provider_op",
      bindingId: BIND,
      installation: { id: "22222222-3333-4444-8555-666666666666", capabilityKey: "tailnet-expose", capabilityVersion: "0.1.0", upstreamVersion: null, manifest: proxyManifest, digests: { proxy: D1 } },
      spec: { provider: "tailnet-expose", op, input: { installationId: INST, needKey: "studio_url", service: "studio", source: { kind: "local_port", port: 41001 }, ...input } },
    });

  it("create publishes the proxy on the tailnet address only, reaching the studio over its installation's bridge", async () => {
    const calls = newCalls();
    await runJob(job(), deps(calls, fakeRuntime(calls, { present: true }), fakeHub(calls)));
    const j = opJob("create");
    const plan = planProviderOp(j, parseProviderOp(j), { installRoot: path.join(root, "installations"), user: "1001:1001", tailnetIp: TS, tailnetPorts: { from: 3045, to: 3049 } });
    const svc = (plan.document.services as Record<string, Record<string, unknown>>).proxy;
    const port = listenPortFor(BIND, { from: 3045, to: 3049 });
    expect(svc.ports).toEqual([`${TS}:${port}:8080/tcp`]);
    expect(svc).not.toHaveProperty("network_mode");
    expect((svc.environment as Record<string, string>).PROXY_UPSTREAM).toBe(`${projectName(INST)}-studio:3045`);
    expect(plan.url).toBe(`http://${TS}:${port}`);

    const calls2 = newCalls();
    const out = await runJob(j, deps(calls2, fakeRuntime(calls2, { present: true }), fakeHub(calls2), {
      config: { installRoot: path.join(root, "installations"), user: "1001:1001", minFreeDiskMb: 1024, tailnetIp: TS, tailnetPorts: { from: 3045, to: 3049 } },
    }));
    expect(out?.status).toBe("done");
    expect(out?.output).toMatchObject({ state: "live", url: `http://${TS}:${port}`, authApplied: "tailnet", public: false });
  });

  it("refuses without a tailnet address, or with one outside 100.64.0.0/10", async () => {
    const calls = newCalls();
    await runJob(job(), deps(calls, fakeRuntime(calls, { present: true }), fakeHub(calls)));
    const j = opJob("create");
    const env = { installRoot: path.join(root, "installations"), user: "1001:1001" };
    expect(() => planProviderOp(j, parseProviderOp(j), env)).toThrow(ProviderOpRefusal);
    expect(() => planProviderOp(j, parseProviderOp(j), { ...env, tailnetIp: "0.0.0.0" })).toThrow(/tailnet IPv4/);
    expect(isTailnetIPv4("100.64.0.5")).toBe(true);
    expect(isTailnetIPv4("10.10.0.60")).toBe(false);
    expect(isTailnetIPv4("100.128.0.1")).toBe(false);
  });

  it("a failed create removes what it started and says failed in the contract output", async () => {
    const calls = newCalls();
    await runJob(job(), deps(calls, fakeRuntime(calls, { present: true }), fakeHub(calls)));
    const calls2 = newCalls();
    const rt = fakeRuntime(calls2, { present: true });
    const out = await runJob(opJob("create"), deps(calls2, rt, fakeHub(calls2), {
      config: { installRoot: path.join(root, "installations"), user: "1001:1001", minFreeDiskMb: 1024, tailnetIp: TS },
      fetchImpl: async () => new Response("", { status: 502 }),
    }));
    expect(out?.status).toBe("timeout");
    expect(out?.output).toMatchObject({ state: "failed", url: null });
    expect(rt.downs).toEqual([`synap-b${BIND.replace(/-/g, "").slice(0, 11)}`]);
    expect(fs.existsSync(path.join(root, "installations", "bindings", BIND))).toBe(false);
  });

  it("refuses an unknown provider or a binding-less op", () => {
    expect(() => parseProviderOp(job({ kind: "provider_op", bindingId: BIND, spec: { provider: "ngrok", op: "create", input: {} } }))).toThrow(/no computer-side op/);
    expect(() => parseProviderOp({ ...opJob("create"), bindingId: null })).toThrow(/needs the binding/);
  });
});

// ── logs and wire ────────────────────────────────────────────────────────────

describe("logs", () => {
  it("masks known secrets and credential shapes, and caps each end", () => {
    expect(maskSecrets("token=abc123def456 and SECRET_VALUE", ["SECRET_VALUE"])).toBe("token=*** and ***");
    const big = "x".repeat(3 * HOST_LOG_CAP);
    const log = toHostLog(big);
    expect(Buffer.byteLength(log.head!, "utf8")).toBeLessThanOrEqual(HOST_LOG_CAP);
    expect(Buffer.byteLength(log.tail!, "utf8")).toBeLessThanOrEqual(HOST_LOG_CAP);
    expect(log.truncated).toBe(true);
    expect(log.totalBytes).toBe(3 * HOST_LOG_CAP);
  });
});

describe("wire", () => {
  it("calls the host-job routes with the computer's key and turns 404/409 into a lost lease", async () => {
    const seen: Array<{ url: string; auth: string | null; body: unknown }> = [];
    let status = 200;
    const hub = createHostHub({ podUrl: "https://pod.example/", apiKey: "k1" }, async (url, init) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ job: null, leaseExpiresAt: new Date().toISOString(), stopRequested: false, logsRequested: false }), { status });
    });
    expect(await hub.lease()).toBeNull();
    await hub.heartbeat(job(), "running");
    expect(seen.map((s) => s.url)).toEqual([
      "https://pod.example/api/hub/host-jobs/lease",
      `https://pod.example/api/hub/host-jobs/${job().id}/heartbeat`,
    ]);
    // Every lease names this runner process, so the pod sees a restart and checks the tools again.
    expect(seen[0]!.body).toEqual({ os: process.platform, arch: process.arch, runner: RUNNER_ID });
    expect(RUNNER_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(seen[1]).toMatchObject({ auth: "Bearer k1", body: { leaseId: job().leaseId, phase: "running" } });
    status = 409;
    await expect(hub.finish(job(), { status: "done" })).rejects.toBeInstanceOf(HostLeaseLostError);
  });
});

// ── tool installations (one installer, reconciliation f75fbb48 §3.3) ─────────

const TOOL_INST = "2b2b2b2b-3c3c-4d4d-8e8e-5f5f5f5f5f5f";

/** media-ffmpeg as approved: a tool (install steps per OS, no services). */
const ffmpegSpec = () => ({
  key: "media-ffmpeg",
  name: "ffmpeg",
  licence: "GPL-2.0-or-later",
  placement: { runsOn: ["computer"] },
  install: { darwin: { steps: [{ kind: "brew", package: "ffmpeg" }] }, linux: { steps: [{ kind: "apt", package: "ffmpeg" }] } },
  verify: { darwin: { command: ["ffmpeg", "-version"], expect: { stdoutMatches: "^ffmpeg version (\\S+)" }, captureVersion: 1 } },
  uninstall: { darwin: { steps: [{ kind: "brew", package: "ffmpeg" }] } },
});

function toolJob(over: Partial<LeasedHostJob> = {}, kind: "tool" | null = "tool"): LeasedHostJob {
  const base = job(over);
  return {
    ...base,
    installation: {
      id: TOOL_INST,
      ...(kind ? { kind } : {}),
      capabilityKey: "media-ffmpeg",
      capabilityVersion: "0.1.0",
      upstreamVersion: null,
      manifest: ffmpegSpec(),
      digests: {},
    },
  };
}

function toolCtx(answers: Record<string, ProcessResult>, over: Partial<RunContext> = {}) {
  const ran: string[][] = [];
  const bin = fs.mkdtempSync(path.join(root, "bin-"));
  for (const p of ["brew", "sudo", "apt-get"]) fs.writeFileSync(path.join(bin, p), "#!/bin/sh\n", { mode: 0o755 });
  const ctx: RunContext = {
    os: "darwin",
    arch: "arm64",
    env: { PATH: bin },
    values: { brewPrefix: "/opt/homebrew", home: root, models: root, workdir: root, tools: root },
    interactive: false,
    say: () => {},
    freeMb: () => 100_000,
    run: async (argv) => {
      ran.push(argv);
      return answers[argv[0]!] ?? { exitCode: 0, stdout: "", stderr: "" };
    },
    ...over,
  };
  return { ctx, ran };
}

const FF_OK: ProcessResult = { exitCode: 0, stdout: "ffmpeg version 7.1.1 Copyright", stderr: "" };
const FF_GONE: ProcessResult = { exitCode: null, stdout: "", stderr: "", error: "ffmpeg is not installed on this computer" };

describe("runJob: a tool installation", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(root, "home-"));
    vi.stubEnv("HOME", home);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("install: the declared steps run only after the running heartbeat; the finish carries the version, OS, CPU and the check", async () => {
    const calls = newCalls();
    const { ctx: tctx, ran } = toolCtx({ ffmpeg: FF_OK });
    const hub = fakeHub(calls);
    const heartbeat = hub.heartbeat;
    hub.heartbeat = async (j, phase) => {
      if (phase === "running") calls.order.push(`ran-before-running:${ran.length}`);
      return heartbeat(j, phase);
    };
    const out = await runJob(toolJob(), deps(calls, fakeRuntime(calls), hub, { toolContext: () => tctx }));
    expect(out?.status).toBe("done");
    expect(calls.order).toEqual(["heartbeat:setup", "ran-before-running:0", "heartbeat:running", "finish"]);
    expect(ran).toEqual([["brew", "install", "ffmpeg"], ["ffmpeg", "-version"]]);
    const f = calls.finishes[0]!;
    expect(f).toMatchObject({ status: "done", observedVersion: "7.1.1", os: "darwin", arch: "arm64", verify: { ok: true, exitCode: 0 } });
    expect(f.steps?.map((s) => s.name)).toEqual(["check the approved manifest", "Homebrew: install ffmpeg", "check: ffmpeg -version"]);
    expect(f.verify?.outputSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("a pod that sends no kind: install steps and no services mean a tool", async () => {
    expect(installationKind(toolJob({}, null))).toBe("tool");
    expect(installationKind(job())).toBe("service");
    const both = toolJob({}, null);
    both.installation.manifest = { ...ffmpegSpec(), services: manifest().services };
    expect(installationKind(both)).toBeNull();
    const calls = newCalls();
    const out = await runJob(both, deps(calls, fakeRuntime(calls), fakeHub(calls)));
    expect(out?.status).toBe("failed");
    expect(out?.steps?.[0]?.detail).toMatch(/declares both services and install steps, or neither/);
  });

  it("verify: a check that fails finishes failed WITH the check, so the pod can queue the repair", async () => {
    const calls = newCalls();
    const { ctx: tctx, ran } = toolCtx({ ffmpeg: FF_GONE });
    const out = await runJob(toolJob({ kind: "verify" }), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(ran).toEqual([["ffmpeg", "-version"]]);
    expect(out).toMatchObject({ status: "failed", verify: { ok: false, exitCode: null }, observedVersion: null, os: "darwin" });
  });

  it("verify: a check that passes runs no install step and finishes done", async () => {
    const calls = newCalls();
    const { ctx: tctx, ran } = toolCtx({ ffmpeg: FF_OK });
    const out = await runJob(toolJob({ kind: "verify" }), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(ran).toEqual([["ffmpeg", "-version"]]);
    expect(out).toMatchObject({ status: "done", observedVersion: "7.1.1" });
  });

  it("the lease's locations reach {tools}/<key>/locations.json on a verify, and go when a later lease names none (backend#1680)", async () => {
    const { ctx: tctx } = toolCtx({ ffmpeg: FF_OK });
    const file = path.join(root, "media-ffmpeg", "locations.json");
    const located = toolJob({ kind: "verify" });
    located.installation.locations = { storeOn: { computerId: "c-1", computerName: "devbox", path: "/data/x", location: "devbox:/data/x", libraryId: "lib-1" } };
    const calls = newCalls();
    expect(await runJob(located, deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }))).toMatchObject({ status: "done" });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(located.installation.locations);
    expect(calls.finishes[0]!.steps?.map((s) => s.name)).toContain("settings: write locations.json");
    const calls2 = newCalls();
    expect(await runJob(toolJob({ kind: "verify" }), deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => tctx }))).toMatchObject({ status: "done" });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("remove: the uninstall steps, then the check must FAIL for the job to be done", async () => {
    const calls = newCalls();
    const { ctx: tctx, ran } = toolCtx({ ffmpeg: FF_GONE });
    const out = await runJob(toolJob({ kind: "remove" }), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(ran).toEqual([["brew", "uninstall", "ffmpeg"], ["ffmpeg", "-version"]]);
    expect(out?.status).toBe("done");
    const still = toolCtx({ ffmpeg: FF_OK });
    const calls2 = newCalls();
    const out2 = await runJob(toolJob({ kind: "remove" }), deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => still.ctx }));
    expect(out2?.status).toBe("failed");
    expect(out2?.steps?.find((s) => !s.ok)).toMatchObject({ name: "check it is gone: ffmpeg -version", detail: expect.stringMatching(/ffmpeg still works on .* after removing it/) });
  });

  it("the worker never runs a step needing admin rights: the job fails and says to run it at the keyboard", async () => {
    const calls = newCalls();
    const { ctx: tctx, ran } = toolCtx({}, { os: "linux", arch: "x64" });
    const out = await runJob(toolJob(), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(ran).toEqual([]);
    expect(out?.status).toBe("failed");
    expect(out?.steps?.find((s) => !s.ok)?.detail).toMatch(/needs admin rights .*run `synap tools install media-ffmpeg` on this computer yourself/);
  });

  it("the worker reads a prerequisite's manifest: media-ffmpeg already works, so media-download installs", async () => {
    // Worker log 2026-11-09: "media-download needs media-ffmpeg first, and this runner cannot read its manifest".
    // The worker passes no toolContext: its jobs run with defaultContext, the same loader as the keyboard.
    const calls = newCalls();
    const bin = fs.mkdtempSync(path.join(root, "bin-"));
    fs.writeFileSync(path.join(bin, "brew"), "#!/bin/sh\n", { mode: 0o755 });
    const ran: string[][] = [];
    const worker = (): RunContext =>
      defaultContext({
        os: "darwin",
        arch: "arm64",
        env: { PATH: bin },
        values: { brewPrefix: "/opt/homebrew", home: root, models: root, workdir: root, tools: root },
        interactive: false,
        freeMb: () => 100_000,
        run: async (argv) => (ran.push(argv), argv[0] === "yt-dlp" ? { exitCode: 0, stdout: "2025.10.22\n", stderr: "" } : FF_OK),
      });
    const download = toolJob();
    download.installation.capabilityKey = "media-download";
    download.installation.manifest = {
      key: "media-download",
      name: "Download media",
      placement: { runsOn: ["computer"], requires: { capabilities: [{ slug: "media-ffmpeg" }] } },
      install: { darwin: { steps: [{ kind: "brew", package: "yt-dlp" }] } },
      verify: { darwin: { command: ["yt-dlp", "--version"], expect: { stdoutMatches: "^(\\S+)" }, captureVersion: 1 } },
    };
    catalogReads.length = 0;
    const out = await runJob(download, deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: worker }));
    expect(catalogReads).toEqual(["media-ffmpeg"]);
    expect(ran).toEqual([["ffmpeg", "-version"], ["brew", "install", "yt-dlp"], ["yt-dlp", "--version"]]);
    expect(out).toMatchObject({ status: "done", observedVersion: "2025.10.22" });
  });

  it("the worker never installs a prerequisite: one that does not work yet is approved on the pod first", async () => {
    const calls = newCalls();
    const ran: string[][] = [];
    const worker = (): RunContext =>
      defaultContext({ os: "darwin", arch: "arm64", env: { PATH: root }, interactive: false, freeMb: () => 100_000, run: async (argv) => (ran.push(argv), FF_GONE) });
    const download = toolJob();
    download.installation.capabilityKey = "media-download";
    download.installation.manifest = {
      key: "media-download",
      name: "Download media",
      placement: { runsOn: ["computer"], requires: { capabilities: [{ slug: "media-ffmpeg" }] } },
      install: { darwin: { steps: [{ kind: "brew", package: "yt-dlp" }] } },
      verify: { darwin: { command: ["yt-dlp", "--version"] } },
    };
    const out = await runJob(download, deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: worker }));
    expect(ran).toEqual([["ffmpeg", "-version"]]);
    expect(out?.status).toBe("failed");
    expect(out?.steps?.find((s) => !s.ok)?.detail).toBe("Download media needs ffmpeg first: approve media-ffmpeg for this computer on the pod, then this one");
  });

  it("a lease lost during the steps: nothing is reported or finished", async () => {
    const calls = newCalls();
    const { ctx: tctx } = toolCtx({ ffmpeg: FF_OK });
    const hub = fakeHub(calls, { heartbeat: (_n, phase) => (phase === "running" ? new HostLeaseLostError("j", 409) : {}) });
    const out = await runJob(toolJob(), deps(calls, fakeRuntime(calls), hub, { toolContext: () => tctx }));
    expect(out).toBeNull();
    expect(calls.finishes).toEqual([]);
  });

  describe("the finish stays inside the pod's limits (job 7b8b69a3, 2026-11-09)", () => {
    // media-matte's swift helper, as the catalog serves it, padded to 300 characters.
    const LONG_URL = `https://cdn.jsdelivr.net/npm/@synap-core/workspace-templates@0.33.0/skills/facecam-edit/${"a".repeat(300 - 106)}/synap-matte.swift`;
    const SWIFT = "print(1)\n";
    const matteJob = () => {
      const j = toolJob();
      j.installation.capabilityKey = "media-matte";
      j.installation.manifest = {
        ...ffmpegSpec(),
        key: "media-matte",
        install: {
          darwin: {
            steps: [
              { kind: "download", url: LONG_URL, sha256: createHash("sha256").update(SWIFT).digest("hex"), dest: "{home}/.synap/bin/synap-matte.swift" },
              { kind: "brew", package: "ffmpeg" },
            ],
          },
        },
      };
      return j;
    };
    /** The pod's schema: a step name past its limit refuses the whole finish (HTTP 400). */
    const strictHub = (calls: Calls) => {
      const hub = fakeHub(calls);
      const finish = hub.finish;
      hub.finish = async (j, body) => {
        const long = body.steps?.find((st) => st.name.length > HOST_STEP_NAME_MAX);
        if (long) throw new HostRequestRefusedError(`POST host-jobs/x/finish failed (HTTP 400): steps.name: Too big`, 400);
        return finish(j, body);
      };
      return hub;
    };
    afterEach(() => vi.unstubAllGlobals());

    it("a manifest step with a 300-character URL installs and the pod records the outcome, every step named in a short label", async () => {
      expect(LONG_URL).toHaveLength(300);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(SWIFT)));
      const calls = newCalls();
      const { ctx: tctx } = toolCtx({ ffmpeg: FF_OK });
      const out = await runJob(matteJob(), deps(calls, fakeRuntime(calls), strictHub(calls), { toolContext: () => tctx }));
      expect(out?.status).toBe("done");
      expect(calls.finishes).toHaveLength(1);
      const names = calls.finishes[0]!.steps!.map((st) => st.name);
      for (const n of names) expect(n.length).toBeLessThanOrEqual(HOST_STEP_NAME_MAX);
      expect(names[1]).toMatch(/^download synap-matte\.swift to synap-matte\.swift/);
    });

    it("a finish the pod still refuses as malformed is sent again with the outcome alone, once", async () => {
      const calls = newCalls();
      const { ctx: tctx } = toolCtx({ ffmpeg: FF_OK });
      const hub = fakeHub(calls);
      const finish = hub.finish;
      let tries = 0;
      hub.finish = async (j, body) => {
        tries += 1;
        if (body.steps) throw new HostRequestRefusedError("POST host-jobs/x/finish failed (HTTP 400): something new", 400);
        return finish(j, body);
      };
      const out = await runJob(toolJob(), deps(calls, fakeRuntime(calls), hub, { toolContext: () => tctx }));
      expect(tries).toBe(2);
      expect(out).toMatchObject({ status: "done", observedVersion: "7.1.1", verify: { ok: true } });
      expect(calls.finishes[0]).not.toHaveProperty("steps");
    });

    it("a label: a URL becomes its file name, then a path; past that it is cut", () => {
      expect(fitStepName("Homebrew: install ffmpeg")).toBe("Homebrew: install ffmpeg");
      expect(fitStepName(`download ${LONG_URL} to /Users/x/.synap/bin/synap-matte.swift (checked against its sha256)`)).toBe(
        "download synap-matte.swift to /Users/x/.synap/bin/synap-matte.swift (checked against its sha256)"
      );
      const cut = fitStepName("x".repeat(500));
      expect(cut).toHaveLength(HOST_STEP_NAME_MAX);
      expect(cut.endsWith("…")).toBe(true);
    });
  });
});

describe("runJob: verify a service", () => {
  it("checks health again and reports it; done when healthy", async () => {
    const calls = newCalls();
    await runJob(job(), deps(calls, fakeRuntime(calls), fakeHub(calls)));
    const again = newCalls();
    const out = await runJob(job({ kind: "verify" }), deps(again, fakeRuntime(again, { present: true }), fakeHub(again)));
    expect(out?.status).toBe("done");
    expect(again.order).toEqual(["heartbeat:setup", "heartbeat:running", "report", "finish"]);
    expect(Object.values(again.reports[0]!.health!.services).every((x) => x.healthy)).toBe(true);
  });

  it("an installation that is not on this computer fails without starting anything", async () => {
    const calls = newCalls();
    const rt = fakeRuntime(calls);
    const out = await runJob(job({ kind: "verify" }), deps(calls, rt, fakeHub(calls)));
    expect(out?.status).toBe("failed");
    expect(rt.ups).toBe(0);
    expect(out?.steps?.find((s) => !s.ok)?.detail).toMatch(/not on this computer: nothing to check/);
  });

  it("an unhealthy service reports its health and finishes failed", async () => {
    const calls = newCalls();
    await runJob(job(), deps(calls, fakeRuntime(calls), fakeHub(calls)));
    const again = newCalls();
    const out = await runJob(job({ kind: "verify" }), deps(again, fakeRuntime(again, { state: () => "exited" }), fakeHub(again), { clocks: { healthMs: 20, startMs: 1000, pullMs: 1000 } }));
    expect(out?.status).toBe("failed");
    expect(again.reports).toHaveLength(1);
  });
});

describe("serveHost: one runner per computer, and a closed door said once", () => {
  it("a computer that may not lease (403) is said once, then waits; it never throws in the worker", async () => {
    const said: string[] = [];
    const calls = newCalls();
    let leases = 0;
    const stop = new AbortController();
    const hub = {
      ...fakeHub(calls),
      lease: async () => {
        leases++;
        if (leases >= 3) stop.abort();
        throw new HostDoorClosedError(403);
      },
    };
    const waits: number[] = [];
    await serveHost(deps(calls, fakeRuntime(calls), hub, { log: (l) => said.push(l) }), {
      idleMs: 1,
      errorWaitMs: 1,
      closedWaitMs: 777,
      signal: stop.signal,
      sleep: async (ms) => void waits.push(ms),
    });
    expect(leases).toBe(3);
    expect(said).toEqual(['this computer does not install from the pod: turn on "Installs from the pod" for it in pod admin › Computers (HTTP 403); asking again every 1 s']);
    expect(waits).toEqual([777, 777, 777]);
  });

  it("a closed door is asked again every 5 min with the pod's own refusal, said once per change, and its opening is said", async () => {
    // The wire as the pod answers (backend host-jobs.ts resolveHostRunner): {code, error}.
    const scope = { code: "SCOPE_REQUIRED", error: 'Insufficient scope: host.runner required. Turn on "Installs from the pod" for this computer.' };
    const notComputer = { code: "NOT_A_COMPUTER", error: "Only a connected computer's own key can run host jobs." };
    const answers: Array<[number, unknown]> = [
      [403, scope],
      [403, scope],
      [403, notComputer],
      [200, { job: null }],
      [200, { job: null }],
    ];
    const stop = new AbortController();
    let asked = 0;
    const hub = createHostHub({ podUrl: "https://pod.example", apiKey: "k" }, async () => {
      const [status, body] = answers[asked++]!;
      if (asked >= answers.length) stop.abort();
      return new Response(JSON.stringify(body), { status });
    });
    const said: string[] = [];
    const waits: number[] = [];
    const calls = newCalls();
    await serveHost(deps(calls, fakeRuntime(calls), hub, { log: (l) => said.push(l) }), {
      idleMs: 1,
      errorWaitMs: 1,
      signal: stop.signal,
      sleep: async (ms) => void waits.push(ms),
    });
    expect(asked).toBe(5);
    // Three closed answers: each re-asked after exactly the default closed wait (5 min); then the idle passes.
    expect(waits).toEqual([300_000, 300_000, 300_000, 1, 1]);
    expect(said).toEqual([
      `this computer does not install from the pod: ${scope.error} (HTTP 403 SCOPE_REQUIRED); asking again every 5 min`,
      `this computer does not install from the pod: ${notComputer.error} (HTTP 403 NOT_A_COMPUTER); asking again every 5 min`,
      "this computer installs from the pod again: leasing its jobs",
    ]);
  });

  it("a long poll: the lease asks the pod to wait; held open, it asks again at once; answered at once, it waits idleMs", async () => {
    const calls = newCalls();
    const asked: Array<{ waitSeconds?: number } | undefined> = [];
    let leases = 0;
    let holdMs = 0;
    const stop = new AbortController();
    const hub = {
      ...fakeHub(calls),
      lease: async (_capacity?: unknown, opts?: { waitSeconds?: number }) => {
        asked.push(opts);
        leases++;
        if (leases >= 2) stop.abort();
        if (holdMs) await new Promise((r) => setTimeout(r, holdMs));
        return null;
      },
    };
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    // A pod that held the empty lease open (600 ms of a 1 s wait): asked again after a short pause.
    holdMs = 600;
    await serveHost(deps(calls, fakeRuntime(calls), hub), { idleMs: 30_000, errorWaitMs: 1, leaseWaitSeconds: 1, signal: stop.signal, sleep });
    expect(waits[0]).toBe(250);
    // A pod that answered at once (it does not know the wait): the idle pass, as before.
    holdMs = 0;
    leases = 0;
    waits.length = 0;
    const stop2 = new AbortController();
    const hub2 = { ...hub, lease: async (_c?: unknown, o?: { waitSeconds?: number }) => { asked.push(o); if (++leases >= 2) stop2.abort(); return null; } };
    await serveHost(deps(calls, fakeRuntime(calls), hub2), { idleMs: 30_000, errorWaitMs: 1, leaseWaitSeconds: 20, signal: stop2.signal, sleep });
    expect(waits[0]).toBe(30_000);
    expect(asked.at(-1)).toEqual({ waitSeconds: 20 });
    // leaseWaitSeconds 0: the lease asks for no wait at all.
    const asked0: unknown[] = [];
    const hub3 = { ...hub, lease: async (...args: unknown[]) => { asked0.push(args.length); return null; } };
    await serveHost(deps(calls, fakeRuntime(calls), hub3), { idleMs: 1, errorWaitMs: 1, leaseWaitSeconds: 0, once: true });
    expect(asked0).toEqual([0]);
  });

  it("the wire: a lease that may wait sends waitSeconds", async () => {
    const seen: unknown[] = [];
    const hub = createHostHub({ podUrl: "https://pod.example/", apiKey: "k1" }, async (_url, init) => {
      seen.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ job: null }), { status: 200 });
    });
    await hub.lease(undefined, { waitSeconds: 20 });
    expect(seen[0]).toMatchObject({ waitSeconds: 20, runner: RUNNER_ID });
  });

  it("while another process holds the computer's runner, this one leases nothing", async () => {
    const calls = newCalls();
    let leases = 0;
    const hub = { ...fakeHub(calls), lease: async () => (leases++, null) };
    await serveHost(deps(calls, fakeRuntime(calls), hub), { idleMs: 1, errorWaitMs: 1, once: true, lock: () => undefined });
    expect(leases).toBe(0);
    let released = 0;
    await serveHost(deps(calls, fakeRuntime(calls), hub), { idleMs: 1, errorWaitMs: 1, once: true, lock: () => () => void released++ });
    expect(leases).toBe(1);
    expect(released).toBeGreaterThanOrEqual(1);
  });

  it("the lock file: a second taker is refused while a live holder has it; a dead holder's lock is taken over", () => {
    const file = path.join(root, "host", "runner.lock");
    const release = takeHostLock(file);
    expect(release).toBeTypeOf("function");
    // A live process other than us (our parent) holds it.
    fs.writeFileSync(file, String(process.ppid));
    expect(takeHostLock(file)).toBeUndefined();
    fs.writeFileSync(file, "999999");
    const again = takeHostLock(file);
    expect(again).toBeTypeOf("function");
    again!();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("the wire: a lease answered 403 or 404 is a closed door, not a lost lease", async () => {
    for (const status of [403, 404]) {
      const hub = createHostHub({ podUrl: "https://pod.example", apiKey: "k" }, async () => new Response("{}", { status }));
      await expect(hub.lease()).rejects.toBeInstanceOf(HostDoorClosedError);
    }
  });

  it("the wire: a closed door carries the pod's code and words; a body that is not a refusal keeps the plain sentence", async () => {
    const closed = async (status: number, body: string) => {
      const hub = createHostHub({ podUrl: "https://pod.example", apiKey: "k" }, async () => new Response(body, { status }));
      return (await hub.lease().then(
        () => undefined,
        (e: unknown) => e
      )) as HostDoorClosedError;
    };
    const e = await closed(403, JSON.stringify({ code: "NOT_A_COMPUTER", error: "Only a connected computer's own key can run host jobs." }));
    expect(e).toBeInstanceOf(HostDoorClosedError);
    expect(e.code).toBe("NOT_A_COMPUTER");
    expect(e.message).toBe("this computer does not install from the pod: Only a connected computer's own key can run host jobs. (HTTP 403 NOT_A_COMPUTER)");
    const plain = await closed(401, "not json");
    expect(plain.code).toBeUndefined();
    expect(plain.message).toMatch(/turn on "Installs from the pod" .* \(HTTP 401\)$/);
    expect((await closed(404, JSON.stringify({ code: "NOT_FOUND", error: "x" }))).message).toBe("this pod has no host-job doors yet (update the pod)");
  });
});

// ── a tool's settings, login item and state (backend#1592) ───────────────────

describe("runJob: a tool's settings, login item and state", () => {
  const REC_INST = "3c3c3c3c-4d4d-4e4e-8f8f-606060606060";
  /** The recorder as backend#1592's fixture declares it, with a brew step instead of its download. */
  const recorderSpec = () => ({
    key: "screen-recorder",
    name: "Synap Recorder",
    licence: "LicenseRef-Synap",
    placement: { runsOn: ["computer"], platforms: [{ os: "darwin" }] },
    install: { darwin: { steps: [{ kind: "brew", package: "synap-recorder" }], bins: { recorder: "{tools}/recorder/SynapRecorder" } } },
    verify: { darwin: { command: ["recorder", "--version"], expect: { stdoutMatches: "^SynapRecorder (\\S+)" }, captureVersion: 1 } },
    uninstall: { darwin: { steps: [{ kind: "brew", package: "synap-recorder" }] } },
    permissions: { filesystem: [{ path: "{setting:storage}", access: "rw" }], devices: ["screen"] },
    loginItem: { darwin: { program: "recorder", args: ["--spool", "{setting:storage}", "--mode", "{setting:mode}"] } },
    settings: {
      version: 2,
      fields: [
        { key: "storage", label: "Storage folder", type: "folder", required: true },
        { key: "mode", label: "Mode", type: "choice", options: [{ value: "all" }, { value: "buffer" }], default: "all" },
      ],
    },
  });
  const recJob = (kind: LeasedHostJob["kind"], settings: Record<string, unknown> = { storage: "~/Rec" }): LeasedHostJob => {
    const base = job({ kind });
    return {
      ...base,
      installation: {
        id: REC_INST,
        kind: "tool",
        capabilityKey: "screen-recorder",
        capabilityVersion: "0.1.0",
        upstreamVersion: null,
        manifest: recorderSpec(),
        digests: {},
        settings,
        settingsVersion: 2,
      },
    };
  };

  const label = "live.synap.tool.screen-recorder";
  const plistFile = () => path.join(root, "Library", "LaunchAgents", `${label}.plist`);
  const stateFile = () => path.join(root, "screen-recorder", "state.json");
  const settingsFile = () => path.join(root, "screen-recorder", "settings.json");

  /**
   * The tool context of host-runner's tool tests, with a launchctl that keeps
   * what is loaded; `onBootstrap` is the program starting (it may write its state).
   */
  function recCtx(opts: { version?: ProcessResult; loaded?: boolean; disabled?: boolean; onBootstrap?: () => void } = {}) {
    let loaded = opts.loaded ?? false;
    const t = toolCtx({});
    const bin = path.join(root, "recorder", "SynapRecorder");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
    const answer = async (argv: string[]): Promise<ProcessResult> => {
      t.ran.push(argv);
      if (argv[0] === "/bin/launchctl") {
        if (argv[1] === "print-disabled")
          return { exitCode: 0, stdout: `disabled services = {\n\t"${label}" => ${opts.disabled ? "disabled" : "enabled"}\n}\n`, stderr: "" };
        if (argv[1] === "bootout" && !loaded) return { exitCode: 113, stdout: "", stderr: "Could not find service" };
        if (argv[1] === "print") return loaded ? { exitCode: 0, stdout: "state = running", stderr: "" } : { exitCode: 113, stdout: "", stderr: "Could not find service" };
        if (argv[1] === "bootstrap") {
          loaded = true;
          opts.onBootstrap?.();
        }
        if (argv[1] === "bootout") loaded = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === bin) return opts.version ?? { exitCode: 0, stdout: "SynapRecorder 1.2.0", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    t.ctx.run = answer;
    t.ctx.uid = 501;
    return t;
  }
  const writeState = (body: Record<string, unknown>, aheadMs = 0) => {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(body));
    if (aheadMs) fs.utimesSync(stateFile(), new Date(Date.now() + aheadMs), new Date(Date.now() + aheadMs));
  };

  it("install: the folder, then settings.json, then the login item loaded; the finish carries the state the new program wrote", async () => {
    const calls = newCalls();
    // The new program writes its state once started (dated a little later: file clocks can lag Date.now() by a tick).
    const { ctx: tctx, ran } = recCtx({ onBootstrap: () => writeState({ state: "running", since: "2026-12-05T01:00:00Z" }, 2000) });
    const out = await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(out?.status).toBe("done");
    expect(ran.map((a) => a.slice(0, 2).join(" "))).toEqual([
      "brew install",
      `${path.join(root, "recorder", "SynapRecorder")} --version`,
      `/bin/launchctl print-disabled`,
      `/bin/launchctl print`,
      `/bin/launchctl bootstrap`,
    ]);
    expect(ran[4]).toEqual(["/bin/launchctl", "bootstrap", "gui/501", plistFile()]);
    expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8"))).toEqual({ version: 2, values: { storage: "~/Rec" } });
    expect(fs.statSync(path.join(root, "Rec")).isDirectory()).toBe(true);
    expect(fs.readFileSync(plistFile(), "utf8")).toContain(`<string>${path.join(root, "Rec")}</string>`);
    const f = calls.finishes[0]!;
    expect(f.steps?.map((s) => s.name)).toEqual([
      "check the approved manifest",
      "check the settings and the login item",
      "Homebrew: install synap-recorder",
      expect.stringMatching(/^check: /),
      "folder: storage",
      "settings: write settings.json",
      `login item ${label}`,
    ]);
    expect(f.steps?.find((s) => s.name === "folder: storage")?.detail).toMatch(/\/Rec: created, writable, /);
    expect(f.toolState).toEqual({ state: "running", since: "2026-12-05T01:00:00.000Z" });
  });

  it("install: a state file left from before the program was (re)started is not sent (the finish clears the pod's)", async () => {
    writeState({ state: "stopped", reason: "only 2.8 GB free" });
    fs.utimesSync(stateFile(), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const calls = newCalls();
    const { ctx: tctx } = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(calls.finishes[0]).not.toHaveProperty("toolState");
  });

  it("update: a state the OLD program writes while the update runs is not sent: the cutoff is when it was booted out", async () => {
    const calls = newCalls();
    const first = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => first.ctx }));
    const t = recCtx({ loaded: true });
    const run = t.ctx.run!;
    t.ctx.run = async (argv, o) => {
      // The old program, still running during the install steps, says it stopped.
      if (argv[0] === "brew") {
        await new Promise((r) => setTimeout(r, 30));
        writeState({ state: "stopped", reason: "old program" });
        await new Promise((r) => setTimeout(r, 30));
      }
      return run(argv, o);
    };
    const calls2 = newCalls();
    const out = await runJob(recJob("update"), deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => t.ctx }));
    expect(out?.status).toBe("done");
    expect(calls2.finishes[0]).not.toHaveProperty("toolState");
  });

  it("update: the plist is rewritten and reloaded (bootout, then bootstrap)", async () => {
    const calls = newCalls();
    const first = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => first.ctx }));
    const { ctx: tctx, ran } = recCtx({ loaded: true });
    const out = await runJob(recJob("update", { storage: "~/Rec2", mode: "buffer" }), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(out?.status).toBe("done");
    expect(ran.filter((a) => a[0] === "/bin/launchctl").map((a) => a[1])).toEqual(["print-disabled", "print", "bootout", "print", "bootstrap"]);
    expect(fs.readFileSync(plistFile(), "utf8")).toContain("<string>buffer</string>");
    expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8")).values).toEqual({ storage: "~/Rec2", mode: "buffer" });
  });

  it("verify: settings.json written again, the login item checked loaded, the tool's last state sent whatever its age", async () => {
    const calls = newCalls();
    const first = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => first.ctx }));
    fs.rmSync(settingsFile());
    writeState({ state: "stopped", reason: "only 2.8 GB free", since: "2026-12-04T20:00:00+01:00" });
    fs.utimesSync(stateFile(), new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
    const ok = recCtx({ loaded: true });
    const calls2 = newCalls();
    const out = await runJob(recJob("verify"), deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => ok.ctx }));
    expect(out?.status).toBe("done");
    expect(fs.existsSync(settingsFile())).toBe(true);
    expect(ok.ran.filter((a) => a[0] === "/bin/launchctl").map((a) => a[1])).toEqual(["print"]);
    expect(calls2.finishes[0]!.steps).toContainEqual(expect.objectContaining({ name: `login item ${label}: loaded`, ok: true }));
    expect(calls2.finishes[0]!.toolState).toEqual({ state: "stopped", reason: "only 2.8 GB free", since: "2026-12-04T19:00:00.000Z" });
  });

  it("verify: a login item that is not loaded fails the job and says it will not start at sign-in (never reloaded by a verify)", async () => {
    const calls = newCalls();
    const first = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => first.ctx }));
    const gone = recCtx({ loaded: false });
    const calls2 = newCalls();
    const out = await runJob(recJob("verify"), deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => gone.ctx }));
    expect(out?.status).toBe("failed");
    expect(out?.verify?.ok).toBe(true);
    expect(out?.steps?.find((s) => !s.ok)).toMatchObject({ name: `login item ${label}: not loaded` });
    expect(gone.ran.some((a) => a[1] === "bootstrap")).toBe(false);
  });

  it("remove: the login item stops BEFORE the uninstall steps; its plist, settings.json and state.json go; no state is sent", async () => {
    const calls = newCalls();
    const first = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => first.ctx }));
    writeState({ state: "running" });
    const { ctx: tctx, ran } = recCtx({ loaded: true, version: { exitCode: null, stdout: "", stderr: "", error: "not installed" } });
    const calls2 = newCalls();
    const out = await runJob(recJob("remove"), deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => tctx }));
    expect(out?.status).toBe("done");
    const bootout = ran.findIndex((a) => a[1] === "bootout");
    const uninstall = ran.findIndex((a) => a[0] === "brew");
    expect(bootout).toBeGreaterThanOrEqual(0);
    expect(bootout).toBeLessThan(uninstall);
    for (const f of [plistFile(), settingsFile(), stateFile()]) expect(fs.existsSync(f)).toBe(false);
    expect(calls2.finishes[0]).not.toHaveProperty("toolState");
  });

  it("a LaunchAgent at the name that Synap did not write: refused before anything runs, left as it is", async () => {
    fs.mkdirSync(path.dirname(plistFile()), { recursive: true });
    const theirs = `<plist><dict><key>Label</key><string>${label}</string></dict></plist>`;
    fs.writeFileSync(plistFile(), theirs);
    for (const kind of ["install", "remove"] as const) {
      const calls = newCalls();
      const { ctx: tctx, ran } = recCtx();
      const out = await runJob(recJob(kind), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
      expect(out?.status).toBe("failed");
      expect(ran).toEqual([]);
      expect(out?.steps?.find((s) => !s.ok)?.detail).toMatch(/was not written by Synap/);
      expect(calls.order).not.toContain("heartbeat:running");
      expect(fs.readFileSync(plistFile(), "utf8")).toBe(theirs);
    }
  });

  it("a setting that would open a second line or read as an option: refused before anything runs", async () => {
    for (const settings of [{ storage: "/x\nKeepAlive" }, { storage: "/x", mode: "--evil" }]) {
      const calls = newCalls();
      const { ctx: tctx, ran } = recCtx();
      const out = await runJob(recJob("install", settings), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
      expect(out?.status).toBe("failed");
      expect(ran).toEqual([]);
      expect(calls.order).not.toContain("heartbeat:running");
      expect(fs.existsSync(plistFile())).toBe(false);
    }
  });

  it("verify: a login item the person turned off is not a failure: the tool reads paused, and it is never turned back on", async () => {
    const calls = newCalls();
    const first = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => first.ctx }));
    const off = recCtx({ loaded: false, disabled: true });
    const calls2 = newCalls();
    const out = await runJob(recJob("verify"), deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => off.ctx }));
    expect(out?.status).toBe("done");
    expect(out?.toolState).toEqual({ state: "paused", reason: "turned off by you in Login Items" });
    expect(off.ran.some((a) => a[1] === "bootstrap" || a[1] === "enable")).toBe(false);
    // An update (a repair) leaves it off too.
    const calls3 = newCalls();
    const up = await runJob(recJob("update"), deps(calls3, fakeRuntime(calls3), fakeHub(calls3), { toolContext: () => off.ctx }));
    expect(up?.status).toBe("done");
    expect(up?.toolState).toEqual({ state: "paused", reason: "turned off by you in Login Items" });
    expect(off.ran.some((a) => a[1] === "bootstrap")).toBe(false);
  });

  it("update: a version that drops both settings and the login item removes the old login item and settings.json", async () => {
    const calls = newCalls();
    const first = recCtx();
    await runJob(recJob("install"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => first.ctx }));
    const bare = recJob("update");
    const m = bare.installation.manifest as Record<string, unknown>;
    delete m.settings;
    delete m.loginItem;
    delete m.permissions;
    bare.installation.settings = {};
    bare.installation.settingsVersion = null;
    const { ctx: tctx, ran } = recCtx({ loaded: true });
    const calls2 = newCalls();
    const out = await runJob(bare, deps(calls2, fakeRuntime(calls2), fakeHub(calls2), { toolContext: () => tctx }));
    expect(out?.status).toBe("done");
    expect(ran.filter((a) => a[0] === "/bin/launchctl").map((a) => a[1])).toEqual(["bootout", "print"]);
    expect(fs.existsSync(plistFile())).toBe(false);
    expect(fs.existsSync(settingsFile())).toBe(false);
  });

  it("remove: a declared login item whose plist is already gone is still booted out by its label", async () => {
    const { ctx: tctx, ran } = recCtx({ loaded: true, version: { exitCode: null, stdout: "", stderr: "", error: "not installed" } });
    const calls = newCalls();
    const out = await runJob(recJob("remove"), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(out?.status).toBe("done");
    expect(ran[0]).toEqual(["/bin/launchctl", "bootout", `gui/501/${label}`]);
  });

  it("a finish the pod refuses as malformed is sent again WITHOUT the tool's state", async () => {
    const calls = newCalls();
    const { ctx: tctx } = recCtx({ onBootstrap: () => writeState({ state: "running" }, 2000) });
    const hub = fakeHub(calls);
    const finish = hub.finish;
    hub.finish = async (j, body) => {
      if (body.toolState) throw new HostRequestRefusedError("POST host-jobs/x/finish failed (HTTP 400): toolState", 400);
      return finish(j, body);
    };
    const out = await runJob(recJob("install"), deps(calls, fakeRuntime(calls), hub, { toolContext: () => tctx }));
    expect(out?.status).toBe("done");
    expect(calls.finishes).toHaveLength(1);
    expect(calls.finishes[0]).not.toHaveProperty("toolState");
  });

  it("a tool with no settings and no login item: nothing more than before (no step, no file, no launchctl)", async () => {
    const calls = newCalls();
    const { ctx: tctx, ran } = toolCtx({ ffmpeg: FF_OK });
    await runJob(toolJob(), deps(calls, fakeRuntime(calls), fakeHub(calls), { toolContext: () => tctx }));
    expect(ran.some((a) => /launchctl|systemctl/.test(a[0]!))).toBe(false);
    expect(fs.existsSync(path.join(root, "media-ffmpeg"))).toBe(false);
  });
});
