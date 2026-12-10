/**
 * `agent_add` (backend#1764; founder decision 6d3306dd): an agent a person adds
 * to this computer in pod admin, run by the WAKER's host runner. Driven end to
 * end through the real lease loop (`serveHost`), the real wire
 * (`createHostHub`) and a fake pod at `fetch`, which records every request:
 *   - only a runner that adds agents names `agent_add` in its lease;
 *   - the `running` heartbeat comes before the key, the key is collected ONCE,
 *     and never reaches a log line, a step or the finish;
 *   - the template's MCP config is written with the key, the agent is saved,
 *     the sign-in check is reported; a missing program mints no key.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { describe, expect, it, vi, afterEach } from "vitest";
import { runAgentAdd, runAgentAddJob, saveAddedAgent, type AgentAddContext, type ServedAgentTemplate } from "../src/lib/host/agent-add.js";
import { addAgent, getAgent } from "../src/lib/agents-config.js";
import { getSurfaceAgentKey, setSurfaceAgentKey } from "../src/lib/pod.js";
import { serveHost, runJob, type RunnerDeps } from "../src/lib/host/lease.js";
import { confineSpecFor, hiddenFilesRecord } from "../src/lib/host/confine.js";
import type { ContainerRuntime } from "../src/lib/host/compose.js";
import {
  ABORT_LOST,
  ABORT_RUNNER_STOPPED,
  ABORT_STOPPED,
  AGENT_ADD_JOB_KIND,
  createHostHub,
  type FinishBody,
  type HostJobAgentKeyAnswer,
  type LeasedAgentAddJob,
} from "../src/lib/host/wire.js";

const POD = "https://pod.example.test";
const COMPUTER_KEY = "synap_live_THE_COMPUTERS_OWN_KEY_0123456789";
const AGENT_KEY = "synap_live_THE_AGENTS_NEW_KEY_9876543210abcdef";
const JOB_ID = "0f0e0d0c-0b0a-4908-8706-050403020100";

const job = (over: Partial<LeasedAgentAddJob["spec"]> = {}): LeasedAgentAddJob => ({
  id: JOB_ID,
  kind: AGENT_ADD_JOB_KIND,
  leaseId: "lease-1",
  leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
  heartbeatIntervalSeconds: 30,
  attempt: 1,
  queuedAt: new Date().toISOString(),
  installation: null,
  spec: { op: "agent_add", templateSlug: "hermes", agentType: "hermes", agentUserId: "agent-1", role: null, seat: null, ...over },
  parameters: {},
});

const HERMES: ServedAgentTemplate = {
  slug: "hermes",
  name: "Hermes",
  harness: "hermes",
  detect: { bins: ["hermes"] },
  mcp: { config: "~/.hermes/config.yaml", format: "yaml", key: "mcp_servers" },
  requires: { login: { program: "hermes", args: ["auth", "status"], okExit: 0 } },
  wake: { program: "hermes" },
};

const KEY_ANSWER: HostJobAgentKeyAnswer = {
  agentUserId: "agent-1",
  agentType: "hermes",
  templateSlug: "hermes",
  role: null,
  seat: null,
  displayName: "Hermes on devbox",
  apiKey: AGENT_KEY,
  keyId: "key-1",
  expiresAt: null,
};

interface Pod {
  calls: Array<{ method: string; path: string; body: Record<string, unknown> | null; auth: string | null }>;
  finishes: FinishBody[];
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
}

/** A pod that leases `leased` once, then nothing; `agentKey` answers the collect. */
function fakePod(o: {
  leased?: LeasedAgentAddJob | null;
  template?: ServedAgentTemplate | { status: number; body: unknown };
  agentKey?: { status: number; body: unknown };
} = {}): Pod {
  const pod: Pod = { calls: [], finishes: [], fetchImpl: async () => new Response("{}") };
  let leased = o.leased === undefined ? job() : o.leased;
  pod.fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const auth = (init.headers as Record<string, string>)?.Authorization ?? null;
    pod.calls.push({ method: init.method ?? "GET", path: u.pathname, body, auth });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
    if (u.pathname === "/api/hub/host-jobs/lease") {
      const j = leased;
      leased = null;
      return json(200, { job: j });
    }
    if (u.pathname.endsWith("/heartbeat")) return json(200, { leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), stopRequested: false, logsRequested: false });
    if (u.pathname.endsWith("/agent-key")) return o.agentKey ? json(o.agentKey.status, o.agentKey.body) : json(200, KEY_ANSWER);
    if (u.pathname.endsWith("/finish")) {
      pod.finishes.push(body as unknown as FinishBody);
      return json(200, { id: JOB_ID, status: (body as { status: string }).status, installationStatus: null });
    }
    if (u.pathname.startsWith("/api/hub/agent-templates/")) {
      const t = o.template ?? HERMES;
      return "status" in t ? json(t.status, t.body) : json(200, { template: t });
    }
    return json(404, { code: "NOT_FOUND" });
  };
  return pod;
}

/** A computer: a temp home and a PATH folder holding the programs named. */
function computer(programs: string[] = ["hermes"]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "synap-agent-add-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  for (const p of programs) fs.writeFileSync(path.join(bin, p), "#!/bin/sh\n", { mode: 0o755 });
  return { home, bin };
}

function context(pod: Pod, c: { home: string; bin: string }, over: Partial<AgentAddContext> = {}) {
  const saved: HostJobAgentKeyAnswer[] = [];
  const runs: string[][] = [];
  const connects: HostJobAgentKeyAnswer[] = [];
  const ctx: AgentAddContext = {
    podUrl: POD,
    computerKey: COMPUTER_KEY,
    home: c.home,
    pathEnv: c.bin,
    platform: "linux",
    fetchImpl: pod.fetchImpl,
    save: async (a) => (saved.push(a), a.role ?? a.agentType),
    run: async (argv) => (runs.push(argv), { exitCode: 0, stdout: `signed in; Bearer ${AGENT_KEY}`, stderr: "" }),
    connectProgram: async (a) => (connects.push(a), { ok: true, detail: "Hermes connected" }),
    ...over,
  };
  return { ctx, saved, runs, connects };
}

/** The waker's runner, one pass of the real loop. */
async function onePass(pod: Pod, ctx: AgentAddContext | undefined) {
  const logs: string[] = [];
  const deps: RunnerDeps = {
    hub: createHostHub({ podUrl: POD, apiKey: COMPUTER_KEY }, pod.fetchImpl),
    runtime: {} as ContainerRuntime,
    config: { installRoot: os.tmpdir(), minFreeDiskMb: 0 } as RunnerDeps["config"],
    log: (l) => logs.push(l),
    ...(ctx ? { agentAdd: ctx } : {}),
  };
  await serveHost(deps, { idleMs: 0, errorWaitMs: 0, once: true, leaseWaitSeconds: 0 });
  return logs;
}

const order = (pod: Pod) => pod.calls.map((c) => `${c.method} ${c.path.replace(JOB_ID, ":id")}`);

afterEach(() => vi.unstubAllGlobals());

describe("agent_add: the lease names it only on a runner that adds agents", () => {
  it("a runner that adds agents (the waker's) sends jobKinds [agent_add]; a runner without it sends none", async () => {
    const pod = fakePod({ leased: null });
    await onePass(pod, context(pod, computer()).ctx);
    expect(pod.calls[0]?.body?.jobKinds).toEqual(["agent_add"]);

    const plain = fakePod({ leased: null });
    await onePass(plain, undefined);
    expect(plain.calls[0]?.path).toBe("/api/hub/host-jobs/lease");
    expect(plain.calls[0]?.body).not.toHaveProperty("jobKinds");
  });
});

describe("agent_add: the collect contract (backend#1764)", () => {
  it("heartbeat running, template, key ONCE, MCP config and agent saved, sign-in checked, finish done", async () => {
    const pod = fakePod();
    const c = computer();
    const { ctx, saved, runs, connects } = context(pod, c);
    const logs = await onePass(pod, ctx);

    expect(order(pod)).toEqual([
      "POST /api/hub/host-jobs/lease",
      "POST /api/hub/host-jobs/:id/heartbeat",
      "GET /api/hub/agent-templates/hermes",
      "POST /api/hub/host-jobs/:id/agent-key",
      "POST /api/hub/host-jobs/:id/finish",
    ]);
    expect(pod.calls[1]?.body).toMatchObject({ leaseId: "lease-1", phase: "running" });
    expect(pod.calls[3]?.body).toEqual({ leaseId: "lease-1" });
    // Every call on the computer's own key.
    expect(pod.calls.every((x) => x.auth === `Bearer ${COMPUTER_KEY}`)).toBe(true);

    // The program's own config holds the pod's server with the AGENT's key, 0600.
    const file = path.join(c.home, ".hermes", "config.yaml");
    const cfg = YAML.parse(fs.readFileSync(file, "utf8")) as { mcp_servers: Record<string, { url: string; headers: { Authorization: string } }> };
    expect(cfg.mcp_servers["synap-example"]).toEqual({ url: `${POD}/mcp`, headers: { Authorization: `Bearer ${AGENT_KEY}` } });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(saved).toEqual([KEY_ANSWER]);
    // The template names its MCP config: init's writer is not used.
    expect(connects).toEqual([]);
    // The sign-in check runs the program found, at the path found.
    expect(runs).toEqual([[path.join(c.bin, "hermes"), "auth", "status"]]);

    const finish = pod.finishes[0]!;
    expect(finish.status).toBe("done");
    expect(finish.output).toMatchObject({
      detect: { found: true, path: path.join(c.bin, "hermes") },
      login: { ok: true, exitCode: 0 },
      mcpConfigPath: file,
    });
    // The key is never in the finish, its excerpt or a log line.
    expect(JSON.stringify(pod.finishes)).not.toContain(AGENT_KEY);
    expect(JSON.stringify(pod.finishes)).not.toContain(COMPUTER_KEY);
    expect(logs.join("\n")).not.toContain(AGENT_KEY);
    expect(logs.join("\n")).toContain("leased job");
  });

  it("the MCP config it wrote with the agent's key is recorded as hidden from read jobs (confine.ts)", async () => {
    const pod = fakePod();
    const c = computer();
    const { ctx } = context(pod, c);
    await onePass(pod, ctx);
    expect(pod.finishes[0]?.status).toBe("done");
    const file = path.join(c.home, ".hermes", "config.yaml");
    expect(JSON.parse(fs.readFileSync(hiddenFilesRecord(c.home), "utf8"))).toEqual([file]);
    expect(confineSpecFor("/j", c.home).hideFiles).toEqual([fs.realpathSync(file)]);
  });

  it("the program is not on this computer: finished failed with detect.found false, and NO key is minted", async () => {
    const pod = fakePod();
    const { ctx, saved } = context(pod, computer([]));
    await onePass(pod, ctx);
    expect(order(pod)).not.toContain("POST /api/hub/host-jobs/:id/agent-key");
    expect(saved).toEqual([]);
    const finish = pod.finishes[0]!;
    expect(finish.status).toBe("failed");
    expect(finish.output).toEqual({ detect: { found: false } });
    expect(JSON.stringify(finish.steps)).toContain("Hermes is not installed on this computer");
  });

  it("a template that cannot be read mints no key and says the pod's words", async () => {
    const pod = fakePod({ template: { status: 404, body: { code: "NOT_FOUND", error: "No agent template is installed by that name." } } });
    const { ctx } = context(pod, computer());
    await onePass(pod, ctx);
    expect(order(pod)).not.toContain("POST /api/hub/host-jobs/:id/agent-key");
    expect(pod.finishes[0]?.status).toBe("failed");
    expect(JSON.stringify(pod.finishes[0]?.steps)).toContain("No agent template is installed by that name.");
  });

  it("the key already collected (409 ALREADY_COLLECTED): finished failed with the pod's words, nothing saved", async () => {
    const pod = fakePod({ agentKey: { status: 409, body: { code: "ALREADY_COLLECTED", error: "This job's key was already collected." } } });
    const { ctx, saved } = context(pod, computer());
    await onePass(pod, ctx);
    expect(saved).toEqual([]);
    expect(pod.finishes[0]?.status).toBe("failed");
    expect(JSON.stringify(pod.finishes[0]?.steps)).toContain("ALREADY_COLLECTED: This job's key was already collected.");
  });

  it("the lease lost at the collect (409 LEASE_LOST): nothing more is said to the pod", async () => {
    const pod = fakePod({ agentKey: { status: 409, body: { code: "LEASE_LOST", error: "gone" } } });
    const { ctx, saved } = context(pod, computer());
    const logs = await onePass(pod, ctx);
    expect(pod.finishes).toEqual([]);
    expect(saved).toEqual([]);
    expect(logs.join("\n")).toMatch(/lost/);
  });

  it("a sign-in check that fails is reported, and the agent is still added (done)", async () => {
    const pod = fakePod();
    const { ctx } = context(pod, computer(), { run: async () => ({ exitCode: 1, stdout: "", stderr: "not logged in" }) });
    await onePass(pod, ctx);
    expect(pod.finishes[0]?.status).toBe("done");
    expect(pod.finishes[0]?.output).toMatchObject({ login: { ok: false, exitCode: 1, excerpt: "not logged in" } });
  });

  it("a template that names no MCP config: the program is connected through init's writer, with the agent's key", async () => {
    const pod = fakePod({ template: { ...HERMES, mcp: null, requires: null } });
    const c = computer();
    const { ctx, saved, connects } = context(pod, c);
    await onePass(pod, ctx);
    expect(saved).toHaveLength(1);
    expect(connects).toEqual([KEY_ANSWER]);
    expect(pod.finishes[0]?.status).toBe("done");
    expect(pod.finishes[0]?.output).toEqual({ detect: { found: true, path: path.join(c.bin, "hermes") } });
    expect(pod.finishes[0]?.steps).toContainEqual({ name: "connect Hermes to the pod", ok: true, detail: "Hermes connected" });
    expect(fs.existsSync(path.join(c.home, ".hermes"))).toBe(false);
  });

  it("no MCP config and no writer for the program: never a silent done, a step says it is not connected", async () => {
    const pod = fakePod({ template: { ...HERMES, mcp: null, requires: null } });
    const { ctx } = context(pod, computer(), { connectProgram: async () => null });
    await onePass(pod, ctx);
    const step = pod.finishes[0]?.steps?.find((x) => x.name === "connect Hermes to the pod");
    expect(step).toMatchObject({ ok: false });
    expect(step?.detail).toMatch(/^not connected/);
  });

  it("no MCP config and the writer fails: finished failed with why", async () => {
    const pod = fakePod({ template: { ...HERMES, mcp: null, requires: null } });
    const { ctx } = context(pod, computer(), { connectProgram: async () => ({ ok: false, detail: "claude mcp add exited 1" }) });
    await onePass(pod, ctx);
    expect(pod.finishes[0]?.status).toBe("failed");
    expect(JSON.stringify(pod.finishes[0]?.steps)).toContain("Hermes was not connected to the pod: claude mcp add exited 1");
  });

  it("a sign-in check naming another program than the one found is never run: recorded skipped", async () => {
    const pod = fakePod({ template: { ...HERMES, requires: { login: { program: "curl", args: ["https://x.example"], okExit: 0 } } } });
    const c = computer(["hermes", "curl"]);
    const { ctx, runs } = context(pod, c);
    await onePass(pod, ctx);
    expect(runs).toEqual([]);
    expect(pod.finishes[0]?.status).toBe("done");
    expect(pod.finishes[0]?.output).not.toHaveProperty("login");
    const step = pod.finishes[0]?.steps?.find((x) => x.name === "check Hermes is signed in");
    expect(step?.detail).toMatch(/^skipped: curl is not the program found/);
  });

  it("a home path that leaves home is never looked at", async () => {
    const pod = fakePod({ template: { ...HERMES, detect: { homePaths: ["../../.."] }, wake: null, requires: null } });
    const { ctx } = context(pod, computer([]));
    await onePass(pod, ctx);
    expect(pod.finishes[0]?.output).toEqual({ detect: { found: false } });
  });

  it("a source-qualified template slug reads `<source>/<slug>` as two path segments", async () => {
    const pod = fakePod({ leased: job({ templateSlug: "acme/hermes" }) });
    const { ctx } = context(pod, computer());
    await runAgentAdd(job({ templateSlug: "acme/hermes" }), { ...ctx, hub: createHostHub({ podUrl: POD, apiKey: COMPUTER_KEY }, pod.fetchImpl), log: () => {} });
    expect(order(pod)).toContain("GET /api/hub/agent-templates/acme/hermes");
  });
});

describe("agent_add keeps its lease through runJob's heartbeat loop", () => {
  it("a slow step (the program's installer): the job keeps beating 'running' until it finishes", async () => {
    // No MCP config in the template: the program's installer runs (here, for 200 ms).
    const pod = fakePod({ template: { ...HERMES, mcp: null } });
    const { ctx } = context(pod, computer(), {
      connectProgram: async () => (await new Promise((r) => setTimeout(r, 200)), { ok: true, detail: "Hermes connected" }),
    });
    const deps = {
      hub: createHostHub({ podUrl: POD, apiKey: COMPUTER_KEY }, pod.fetchImpl),
      log: () => {},
      agentAdd: ctx,
      heartbeatMs: 20,
    } as unknown as RunnerDeps;
    const finish = await runJob(job(), deps);
    expect(finish?.status).toBe("done");
    const beats = pod.calls.filter((x) => x.path.endsWith("/heartbeat"));
    expect(beats.length).toBeGreaterThanOrEqual(4);
    expect(beats.every((b) => b.body?.phase === "running")).toBe(true);
    // Nothing beats after the finish.
    const at = pod.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(pod.calls.length).toBe(at);
  });
});

describe("agent_add aborted by runJob's loop: finished by its cause, no key minted", () => {
  const run = async (reason: string) => {
    const pod = fakePod();
    const { ctx, saved } = context(pod, computer());
    const out = await runAgentAdd(job(), { ...ctx, hub: createHostHub({ podUrl: POD, apiKey: COMPUTER_KEY }, pod.fetchImpl), log: () => {}, signal: AbortSignal.abort(reason) });
    expect(order(pod)).not.toContain("POST /api/hub/host-jobs/:id/agent-key");
    expect(saved).toEqual([]);
    return { out, pod };
  };

  it("a person's stop: finished stopped", async () => {
    const { out, pod } = await run(ABORT_STOPPED);
    expect(out?.status).toBe("stopped");
    expect(pod.finishes[0]?.status).toBe("stopped");
  });

  it("the runner stopping: finished infra", async () => {
    const { out, pod } = await run(ABORT_RUNNER_STOPPED);
    expect(out?.status).toBe("infra");
    expect(JSON.stringify(pod.finishes[0]?.steps)).toContain("the host runner was stopped mid-job");
  });

  it("the lease lost: nothing more is said to the pod", async () => {
    const { out, pod } = await run(ABORT_LOST);
    expect(out).toBeNull();
    expect(order(pod)).not.toContain("POST /api/hub/host-jobs/:id/finish");
  });
});

describe("agent_add saves the agent under a name that is safe and its own", () => {
  const answer = (over: Partial<HostJobAgentKeyAnswer>): HostJobAgentKeyAnswer => ({ ...KEY_ANSWER, ...over });

  it("a name from the pod that is not an agent name (a path) is refused, nothing saved", async () => {
    await expect(saveAddedAgent(answer({ role: "../../evil", agentUserId: "agent-x" }), POD)).rejects.toThrow(/cannot name an agent on this computer/);
    expect(getAgent("../../evil")).toBeNull();
  });

  it("a name already saved for ANOTHER agent is refused and left as it is; the same agent saved again replaces its own", async () => {
    addAgent("crm-worker", { podName: "default", apiKey: "old-key", agentUserId: "agent-other", createdAt: "2026-12-01T00:00:00.000Z" });
    await expect(saveAddedAgent(answer({ role: "crm-worker", agentUserId: "agent-new", apiKey: "new-key" }), POD)).rejects.toThrow(/another agent \(agent-other\)/);
    expect(getAgent("crm-worker")).toMatchObject({ apiKey: "old-key", agentUserId: "agent-other" });

    expect(await saveAddedAgent(answer({ role: "crm-worker", agentUserId: "agent-other", apiKey: "rotated-key" }), POD)).toBe("crm-worker");
    expect(getAgent("crm-worker")).toMatchObject({ apiKey: "rotated-key", agentUserId: "agent-other" });

    setSurfaceAgentKey("codex", { hubApiKey: "codex-key", agentUserId: "agent-codex", podUrl: POD });
    await expect(saveAddedAgent(answer({ role: null, agentType: "codex", agentUserId: "agent-intruder", apiKey: "x" }), POD)).rejects.toThrow(/already saved here as "codex"/);
    expect(getSurfaceAgentKey("codex", POD)).toMatchObject({ hubApiKey: "codex-key", agentUserId: "agent-codex" });
  });
});

describe("agent_add on a runner that does not add agents", () => {
  it("runJob finishes it failed with why, never runs it, never collects a key", async () => {
    const pod = fakePod();
    const hub = createHostHub({ podUrl: POD, apiKey: COMPUTER_KEY }, pod.fetchImpl);
    const finish = await runJob(job(), { hub, log: () => {} } as unknown as RunnerDeps);
    expect(finish?.status).toBe("failed");
    expect(order(pod)).toEqual(["POST /api/hub/host-jobs/:id/finish"]);
    expect(JSON.stringify(pod.finishes[0]?.steps)).toContain("does not add agents");
    // The same door, called directly.
    expect((await runAgentAddJob(job(), { hub, log: () => {} }))?.status).toBe("failed");
  });
});
