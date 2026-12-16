/**
 * A job WORN by the engine's agent already on this computer (backend 0530,
 * "one agent per program per computer"), CLI side:
 *
 *   1. worn mode never mints a key that would revoke the engine's: a live key
 *      the pod holds that this OS user cannot reuse is a refusal naming
 *      `synap connect <engine>`, never the mint-fresh fallback;
 *   2. the role always reaches the pod: no pre-approved or recorded-active
 *      shortcut returns before the POST, and a recorded request still waiting
 *      is refused (never a second request);
 *   3. the pod's `role` answer is passed through and printed for what it says
 *      (worn, proposed, not wearable, or nothing said: never claimed worn);
 *   4. a device approval names each job of an engine it did not give
 *      (`notWorn`).
 *
 * Against a stubbed pod (fetch) on a throwaway HOME (test/setup/temp-home.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POD = "https://pod.wear.example.test";
const JOB = { role: "crm-worker", roleLabel: "CRM worker" };
const REVIEW = "https://pod-admin.wear.example.test/proposal/p-1";

let calls: Array<{ url: string; auth: string; body?: any }>;

/** A pod: `/setup/agent` answers per test; key-state and auth/status per key. */
function podStub(opts: {
  setupAgent: (body: any) => Record<string, unknown>;
  keyStates?: Record<string, Record<string, unknown>>;
  /** auth/status per key: the agent's id, or an HTTP status for a refusal. */
  status?: Record<string, string | number>;
}) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization?.replace(/^Bearer /, "") ?? "";
    calls.push({ url, auth, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.endsWith("/api/hub/setup/agent")) return json(opts.setupAgent(JSON.parse(String(init?.body))));
    if (url.endsWith("/api/hub/auth/key-state")) return json(opts.keyStates?.[auth] ?? { state: "active" });
    if (url.endsWith("/api/hub/auth/status")) {
      const s = opts.status?.[auth] ?? "agent-claude";
      return typeof s === "number" ? json({ error: "no" }, s) : json({ userId: s });
    }
    return json({ error: "no" }, 404);
  });
}

const setupCalls = () => calls.filter((c) => c.url.endsWith("/api/hub/setup/agent"));

/** The pod with a live key for Claude Code on this instance: never mints, answers the role. */
const liveKeyPod = (state: string) => (body: any) =>
  body.idempotent
    ? { alreadyValid: true, agentUserId: "agent-claude", role: { slug: "crm-worker", label: "CRM worker", state } }
    : { hubApiKey: "fresh-key", agentUserId: "agent-claude" };

let out: string[];

beforeEach(() => {
  vi.stubEnv("HOME", fs.mkdtempSync(path.join(os.tmpdir(), "synap-wear-")));
  calls = [];
  out = [];
  const keep = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

// ─── 1. never a mint that revokes the engine's key ───────────────────────────

describe("worn: the engine's live key is never replaced", () => {
  it("the pod holds a live key this OS user does not hold: refused, naming `synap connect claude-code`, nothing minted", async () => {
    vi.stubGlobal("fetch", podStub({ setupAgent: liveKeyPod("proposed") }));
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    await expect(
      provisionAgentKey(POD, "computer-key", "claude-code", { surfaceName: "claude-code", idempotent: true, wearJob: true, job: JOB })
    ).rejects.toThrow(/synap connect claude-code/);
    // One ask (idempotent), never the mint-fresh fallback.
    expect(setupCalls()).toHaveLength(1);
    expect(setupCalls()[0]!.body).toMatchObject({ idempotent: true, role: "crm-worker" });
  });

  it("the key this OS user holds was refused by the pod (401): refused the same way, nothing minted", async () => {
    vi.stubGlobal("fetch", podStub({ setupAgent: liveKeyPod("proposed"), status: { "dead-key": 401 } }));
    const pod = await import("../src/lib/pod.js");
    pod.setSurfaceAgentKey("claude-code", { hubApiKey: "dead-key", agentUserId: "agent-claude", podUrl: POD });
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    await expect(
      provisionAgentKey(POD, "computer-key", "claude-code", { surfaceName: "claude-code", idempotent: true, wearJob: true, job: JOB })
    ).rejects.toThrow(/synap connect claude-code/);
    expect(setupCalls()).toHaveLength(1);
  });

  it("other callers keep today's rule: no key held → a fresh key is minted (positive control)", async () => {
    vi.stubGlobal("fetch", podStub({ setupAgent: liveKeyPod("proposed") }));
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    const r = await provisionAgentKey(POD, "computer-key", "claude-code", {
      surfaceName: "claude-code",
      idempotent: true,
      requireApproval: false,
    });
    expect(r.hubApiKey).toBe("fresh-key");
    expect(setupCalls()).toHaveLength(2);
  });
});

// ─── 2. the role always reaches the pod ──────────────────────────────────────

describe("worn: the role is always sent", () => {
  it("a pre-approved key for the engine does not short-cut the ask: the role is POSTed and the pod's answer returned", async () => {
    vi.stubGlobal("fetch", podStub({ setupAgent: liveKeyPod("worn") }));
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    presetApprovedKey("claude-code", { hubApiKey: "pre-key", agentUserId: "agent-claude" });
    const pod = await import("../src/lib/pod.js");
    pod.setSurfaceAgentKey("claude-code", { hubApiKey: "held-key", agentUserId: "agent-claude", podUrl: POD });
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    const r = await provisionAgentKey(POD, "computer-key", "claude-code", {
      surfaceName: "claude-code",
      idempotent: true,
      wearJob: true,
      job: JOB,
    });
    expect(setupCalls()).toHaveLength(1);
    expect(setupCalls()[0]!.body).toMatchObject({ role: "crm-worker", roleLabel: "CRM worker", idempotent: true });
    expect(r).toMatchObject({ hubApiKey: "held-key", reused: true, role: { slug: "crm-worker", state: "worn" } });
  });

  it("a recorded request that went live is still asked (idempotent), and its key is the one reused", async () => {
    vi.stubGlobal("fetch", podStub({ setupAgent: liveKeyPod("worn") }));
    const pod = await import("../src/lib/pod.js");
    pod.setPendingAgentKey("claude-code", {
      hubApiKey: "recorded-key",
      agentUserId: "agent-claude",
      podUrl: POD,
      keyId: "k-recorded",
      approvalUrl: REVIEW,
      createdAt: new Date().toISOString(),
    });
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    const r = await provisionAgentKey(POD, "computer-key", "claude-code", {
      surfaceName: "claude-code",
      idempotent: true,
      wearJob: true,
      job: JOB,
    });
    expect(setupCalls()).toHaveLength(1);
    expect(setupCalls()[0]!.body).toMatchObject({ role: "crm-worker" });
    expect(r).toMatchObject({ hubApiKey: "recorded-key", keyId: "k-recorded", reused: true, role: { state: "worn" } });
    expect(pod.getPendingAgentKey("claude-code", POD)).toBeNull();
  });

  it("a recorded request still waiting for approval: refused with its link, no second request filed", async () => {
    vi.stubGlobal(
      "fetch",
      podStub({
        setupAgent: liveKeyPod("worn"),
        keyStates: { "recorded-key": { state: "awaiting_approval", approvalUrl: REVIEW } },
      })
    );
    const pod = await import("../src/lib/pod.js");
    pod.setPendingAgentKey("claude-code", {
      hubApiKey: "recorded-key",
      agentUserId: "agent-claude",
      podUrl: POD,
      keyId: "k-recorded",
      approvalUrl: REVIEW,
      createdAt: new Date().toISOString(),
    });
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    const err = await provisionAgentKey(POD, "computer-key", "claude-code", {
      surfaceName: "claude-code",
      idempotent: true,
      wearJob: true,
      job: JOB,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("A connection of claude-code from this computer is waiting for your approval");
    expect((err as Error).message).toContain(REVIEW);
    expect(setupCalls()).toHaveLength(0);
    // Still recorded: the person approves THAT one.
    expect(pod.getPendingAgentKey("claude-code", POD)?.keyId).toBe("k-recorded");
  }, 3000);
});

// ─── 3. the pod's answer, passed through and printed for what it says ───────

describe("the pod's role answer", () => {
  it("is returned from a fresh mint too (a pod that minted with the role)", async () => {
    vi.stubGlobal(
      "fetch",
      podStub({
        setupAgent: () => ({
          hubApiKey: "new-key",
          agentUserId: "agent-claude",
          role: { slug: "crm-worker", label: null, state: "proposed", proposalId: "p-1", reviewUrl: REVIEW },
        }),
      })
    );
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    const r = await provisionAgentKey(POD, "computer-key", "claude-code", { requireApproval: false, job: JOB });
    expect(r.role).toEqual({ slug: "crm-worker", label: null, state: "proposed", proposalId: "p-1", reviewUrl: REVIEW });
  });

  it("addRoleAgent asks with wearJob on a 0530 pod and returns the pod's role; not wearable → refused, nothing saved", async () => {
    const { addRoleAgent } = await import("../src/lib/role-agent.js");
    const saved: string[] = [];
    const deps = (state: string) => ({
      feature: async () => "yes" as const,
      oneAgent: async () => "yes" as const,
      duties: async () => null,
      instanceId: (s: string) => `m-${s}`,
      save: (n: string) => void saved.push(n),
      provision: vi.fn(async () => ({
        hubApiKey: "held-key",
        agentUserId: "agent-claude",
        reused: true,
        role: { slug: "crm-worker", label: "CRM worker", state },
      })) as never,
    });
    const worn = deps("worn");
    const ok = await addRoleAgent({ podUrl: POD, computerKey: "computer-key" }, "claude-code", JOB, {}, worn);
    expect(ok).toMatchObject({ ok: true, mode: "wear", role: { state: "worn" } });
    expect((worn.provision as any).mock.calls[0][3]).toMatchObject({ wearJob: true, idempotent: true, surfaceName: "claude-code" });
    expect(saved).toEqual(["crm-worker"]);

    saved.length = 0;
    const no = await addRoleAgent({ podUrl: POD, computerKey: "computer-key" }, "claude-code", JOB, {}, deps("not_wearable"));
    expect(no.ok).toBe(false);
    if (!no.ok) expect(no.error).toContain("does not let claude-code on this computer be CRM worker");
    expect(saved).toEqual([]);
  });

  it("printed: worn says the same agent; proposed says waiting, with its link; nothing said is never 'worn'", async () => {
    const { printRoleAgentAdded } = await import("../src/lib/role-agent.js");

    printRoleAgentAdded(JOB, "claude-code", { mode: "wear", role: { slug: "crm-worker", label: "CRM worker", state: "worn" } });
    expect(out.join("\n")).toContain("claude-code on this computer is also CRM worker now: the same agent, no new key.");

    out.length = 0;
    printRoleAgentAdded(JOB, "claude-code", {
      mode: "wear",
      role: { slug: "crm-worker", label: null, state: "proposed", reviewUrl: REVIEW },
    });
    expect(out.join("\n")).toContain("claude-code on this computer asked to also be crm-worker (waiting for your approval).");
    expect(out.join("\n")).toContain(REVIEW);
    expect(out.join("\n")).not.toContain("now: the same agent");

    out.length = 0;
    printRoleAgentAdded(JOB, "claude-code", { mode: "wear" });
    expect(out.join("\n")).toContain("asked to also be CRM worker; the pod did not confirm it.");
    expect(out.join("\n")).not.toContain("now: the same agent");

    out.length = 0;
    printRoleAgentAdded(JOB, "claude-code", { mode: "wear", role: { slug: "crm-worker", label: "CRM worker", state: "not_wearable" } });
    expect(out.join("\n")).toContain("does not let claude-code on this computer be CRM worker: nothing changed.");
    expect(out.join("\n")).not.toContain("synap worker --agent");
    expect(process.exitCode).toBe(1);
  });
});

// ─── 4. the device flow names a job it did not give ─────────────────────────

describe("a device approval's notWorn", () => {
  it("one warning per job of the same engine that was not given", async () => {
    const { deviceNotWornLines } = await import("../src/lib/device-connect.js");
    const lines = deviceNotWornLines({
      agents: [
        {
          agentType: "claude-code",
          agentUserId: "agent-claude",
          name: "CRM worker",
          displayName: "CRM worker · Claude Code on mac",
          apiKey: "secret",
          keyId: "k-1",
          expiresAt: null,
          role: "crm-worker",
          notWorn: [
            { role: "agent-sessions", roleLabel: "Agent sessions" },
            { role: "librarian", roleLabel: null },
          ],
        },
      ],
    });
    expect(lines).toEqual([
      "claude-code was not also given Agent sessions: one agent per program on a computer — give it on its page.",
      "claude-code was not also given librarian: one agent per program on a computer — give it on its page.",
    ]);
    // Never a key in what is printed.
    expect(lines.join("\n")).not.toContain("secret");
  });
});
