/**
 * An agent runs on ONE computer (founder, 29 Nov 2026; decision 59c75aab).
 *
 * On 26 Nov the key of an agent with NO computer (made from a person's key)
 * landed in `agentKeys.claude-code` and `~/.claude/settings.json` beside this
 * computer's own Claude Code agent, and `synap doctor --fix` spread it. Three
 * doors are pinned here, each against a stubbed pod (fetch) on a throwaway
 * HOME (test/setup/temp-home.ts):
 *   1. the worker's binding check: here → silent; no computer → the move
 *      door, with the COMPUTER's key (404 = one line, go on); another
 *      computer → refuse, naming both;
 *   2. key minting: once enrolled, an engine's key is minted with the
 *      computer's key, and a stored/fallback key is reused only when its
 *      agent runs here;
 *   3. the doctor: the key whose agent runs here wins; a computer-less
 *      agent's key is never spread over a computer's agent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KeyLocation } from "../src/lib/key-locations.js";
import type { KeyState } from "../src/lib/key-state.js";

const POD = "https://pod.bind.example.test";
const COMPUTER_ID = "computer-mac";
const OTHER_COMPUTER_ID = "computer-devbox";

type Principal = { id: string; kind: string; name: string | null; hostUserId: string | null; hostName: string | null };
const agentOn = (id: string, hostUserId: string | null, hostName: string | null = null): Principal => ({
  id,
  kind: "agent",
  name: id,
  hostUserId,
  hostName,
});
const COMPUTER: Principal = { id: COMPUTER_ID, kind: "machine", name: "mac", hostUserId: COMPUTER_ID, hostName: "mac" };

let calls: Array<{ url: string; method: string; auth?: string; body?: any }>;

/** A pod: `/users/me` answers each key's principal; the rest per test. */
function podStub(opts: {
  principals: Record<string, Principal | null>;
  move?: () => { status: number; body: unknown };
  setupAgent?: (body: any, auth: string) => Record<string, unknown>;
}) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization?.replace(/^Bearer /, "") ?? "";
    calls.push({ url, method: init?.method ?? "GET", auth, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.endsWith("/api/hub/users/me")) {
      if (!(auth in opts.principals)) return json({ error: "no" }, 401);
      return json({ id: "human-1", scopes: [], isAgent: true, principal: opts.principals[auth] });
    }
    if (url.endsWith("/api/hub/computers/me/agents/move")) {
      const r = opts.move ? opts.move() : { status: 404, body: { error: "Not found" } };
      return json(r.body, r.status);
    }
    if (url.endsWith("/api/hub/setup/agent")) return json(opts.setupAgent!(JSON.parse(String(init?.body)), auth));
    if (url.endsWith("/api/hub/auth/key-state")) return json({ state: "active" });
    if (url.endsWith("/api/hub/auth/status")) return json({ userId: "agent-claude" });
    return json({ error: "no" }, 404);
  });
}

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "synap-bind-"));
  vi.stubEnv("HOME", home);
  calls = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ─── 1. the worker's binding check ─────────────────────────────────────────

describe("the worker binds its agent to this computer", () => {
  const run = async (principals: Record<string, Principal | null>, move?: () => { status: number; body: unknown }) => {
    const { checkAgentBinding } = await import("../src/lib/agent-binding.js");
    const fetch = podStub({ principals, move });
    return checkAgentBinding({ podUrl: POD, agent: "crm-worker", agentKey: "agent-key", computerKey: "computer-key", fetch });
  };
  const moves = () => calls.filter((c) => c.url.endsWith("/computers/me/agents/move"));

  it("its agent runs here: nothing to say, nothing moved", async () => {
    const r = await run({ "agent-key": agentOn("agent-1", COMPUTER_ID), "computer-key": COMPUTER });
    expect(r).toEqual({ kind: "here" });
    expect(moves()).toHaveLength(0);
  });

  it("no computer: asks the move door, with the COMPUTER's key, for its own agent id", async () => {
    const { MOVE_TO_COMPUTER_PATH } = await import("../src/lib/agent-binding.js");
    const r = await run({ "agent-key": agentOn("agent-1", null), "computer-key": COMPUTER }, () => ({
      status: 200,
      body: { agent: { agentUserId: "agent-1", computer: { id: COMPUTER_ID, name: "mac" }, moved: true, fromComputerId: null, clippedKeys: 1 } },
    }));
    expect(r.kind).toBe("moved");
    expect(r.line).toContain("now runs on mac");
    expect(moves()).toHaveLength(1);
    expect(moves()[0]!.url).toBe(`${POD}${MOVE_TO_COMPUTER_PATH}`);
    expect(moves()[0]!.method).toBe("POST");
    expect(moves()[0]!.auth).toBe("computer-key");
    expect(moves()[0]!.body).toEqual({ agentUserId: "agent-1" });
  });

  it("no computer, and a pod without the move door (404): ONE line, and the worker goes on", async () => {
    const r = await run({ "agent-key": agentOn("agent-1", null), "computer-key": COMPUTER });
    expect(r.kind).toBe("note");
    expect(r.line).toMatch(/runs on no computer, and this pod cannot move it to mac yet \(it needs an update\); going on/);
    expect(r.line).not.toContain("\n");
  });

  it("no computer, and this computer already has its own (409 TAKEN): names the duplicate, goes on", async () => {
    const r = await run({ "agent-key": agentOn("agent-1", null), "computer-key": COMPUTER }, () => ({
      status: 409,
      body: { code: "TAKEN", error: "taken", holder: { agentUserId: "agent-2", name: "Claude Code on mac" } },
    }));
    expect(r.kind).toBe("note");
    expect(r.line).toContain("mac already has its own (Claude Code on mac): this one is a duplicate");
  });

  it("the door's own 404 (NOT_FOUND, with a code) is a refusal, not a pod without the door", async () => {
    const r = await run({ "agent-key": agentOn("agent-1", null), "computer-key": COMPUTER }, () => ({
      status: 404,
      body: { code: "NOT_FOUND", error: "No such agent" },
    }));
    expect(r.line).toContain("refused to move it to mac (HTTP 404 NOT_FOUND: No such agent)");
  });

  it("another computer (a copied key): refuses, naming BOTH computers and what to do", async () => {
    const r = await run({ "agent-key": agentOn("agent-1", OTHER_COMPUTER_ID, "devbox"), "computer-key": COMPUTER });
    expect(r.kind).toBe("elsewhere");
    if (r.kind !== "elsewhere") return;
    expect(r.message).toContain("crm-worker is the agent of devbox, not of mac");
    expect(r.message).toContain("copied from devbox");
    expect(r.message).toContain("synap agents remove crm-worker");
    expect(moves()).toHaveLength(0);
  });

  it("an older pod that names no principal: one line, nothing moved, nothing refused", async () => {
    const r = await run({ "agent-key": null, "computer-key": null });
    expect(r.kind).toBe("note");
    expect(r.line).toMatch(/does not say which computer crm-worker runs on/);
    expect(moves()).toHaveLength(0);
  });

  it("bindAgentToThisComputer: a copied key THROWS (the worker does not start); a note is said once", async () => {
    const { bindAgentToThisComputer } = await import("../src/commands/worker.js");
    const said: string[] = [];
    await expect(
      bindAgentToThisComputer("crm-worker", { podUrl: POD, apiKey: "agent-key" }, { computerKey: "computer-key" }, {
        check: async () => ({ kind: "elsewhere", message: "crm-worker is the agent of devbox, not of mac" }),
        say: (l) => said.push(l),
      })
    ).rejects.toThrow(/agent of devbox, not of mac/);
    await bindAgentToThisComputer("crm-worker", { podUrl: POD, apiKey: "agent-key" }, { computerKey: "computer-key" }, {
      check: async () => ({ kind: "note", line: "one line" }),
      say: (l) => said.push(l),
    });
    await bindAgentToThisComputer("crm-worker", { podUrl: POD, apiKey: "agent-key" }, { computerKey: "computer-key" }, {
      check: async () => ({ kind: "here" }),
      say: (l) => said.push(l),
    });
    expect(said).toEqual(["one line"]);
  });
});

// ─── 2. key minting ──────────────────────────────────────────────────────────

describe("once enrolled, an engine's key is minted with the computer's key", () => {
  /** Enrol this computer on POD: the profile the device flow saves. */
  const enrol = async () => {
    const pod = await import("../src/lib/pod.js");
    pod.addPodProfile("home", {
      podUrl: POD,
      workspaceId: "",
      agentUserId: COMPUTER_ID,
      hubApiKey: "computer-key",
      credential: "computer",
      computerName: "mac",
      savedAt: new Date().toISOString(),
    });
  };

  it("which types: programs on this computer yes; cloud apps, server bridges and custom types no", async () => {
    const { runsOnThisComputer } = await import("../src/lib/agent-binding.js");
    for (const t of ["claude-code", "codex", "cursor", "raycast", "claude-desktop"]) expect(runsOnThisComputer(t)).toBe(true);
    for (const t of ["chatgpt", "generic", "discord", "proton", "openwebui", "researcher"]) expect(runsOnThisComputer(t)).toBe(false);
  });

  it("Claude Code: the mint carries the COMPUTER's key, not the caller's person key", async () => {
    await enrol();
    vi.stubGlobal("fetch", podStub({ principals: {}, setupAgent: () => ({ hubApiKey: "new-key", agentUserId: "agent-claude" }) }));
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    await provisionAgentKey(POD, "person-key", "claude-code");
    const mint = calls.find((c) => c.url.endsWith("/setup/agent"))!;
    expect(mint.auth).toBe("computer-key");
  });

  it("not enrolled, a server bridge, or asked as the person: the caller's key mints (unchanged)", async () => {
    const stub = () =>
      vi.stubGlobal("fetch", podStub({ principals: {}, setupAgent: () => ({ hubApiKey: "new-key", agentUserId: "agent-x" }) }));
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    stub();
    await provisionAgentKey(POD, "person-key", "claude-code");
    expect(calls.find((c) => c.url.endsWith("/setup/agent"))!.auth).toBe("person-key");

    await enrol();
    calls = [];
    stub();
    await provisionAgentKey(POD, "operator-key", "discord");
    expect(calls.find((c) => c.url.endsWith("/setup/agent"))!.auth).toBe("operator-key");
  });

  it("a fallback key whose agent has NO computer is not reused: a fresh key is minted, with the computer's key", async () => {
    await enrol();
    let n = 0;
    vi.stubGlobal(
      "fetch",
      podStub({
        // …f40066 of the computer-less agent 3b4dd1 (26 Nov), same user id as the pod named.
        principals: { "old-f40066": agentOn("agent-3b4dd1", null), "computer-key": COMPUTER },
        setupAgent: (body) =>
          ++n === 1 && body.idempotent
            ? { alreadyValid: true }
            : { hubApiKey: "fresh-key", agentUserId: "agent-claude" },
      })
    );
    const pod = await import("../src/lib/pod.js");
    pod.setSurfaceAgentKey("claude-code", { hubApiKey: "old-f40066", agentUserId: "agent-3b4dd1", podUrl: POD });
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    const r = await provisionAgentKey(POD, "person-key", "claude-code", { idempotent: true, surfaceName: "claude-code" });
    expect(r.hubApiKey).toBe("fresh-key");
    expect(r.reused).toBe(false);
    const mints = calls.filter((c) => c.url.endsWith("/setup/agent"));
    expect(mints).toHaveLength(2);
    expect(mints.every((m) => m.auth === "computer-key")).toBe(true);
  });

  it("a fallback key whose agent runs HERE is reused (positive control)", async () => {
    await enrol();
    vi.stubGlobal(
      "fetch",
      podStub({
        principals: { "here-key": agentOn("agent-claude", COMPUTER_ID), "computer-key": COMPUTER },
        setupAgent: () => ({ alreadyValid: true, agentUserId: "agent-claude" }),
      })
    );
    const { provisionAgentKey } = await import("../src/lib/targets.js");
    const r = await provisionAgentKey(POD, "person-key", "claude-code", {
      idempotent: true,
      surfaceName: "claude-code",
      fallbackCandidate: "here-key",
    });
    expect(r).toMatchObject({ hubApiKey: "here-key", reused: true });
    expect(calls.filter((c) => c.url.endsWith("/setup/agent"))).toHaveLength(1);
  });
});

// ─── 3. the doctor ───────────────────────────────────────────────────────────

describe("doctor: the key whose agent runs here wins", () => {
  const loc = (kind: KeyLocation["kind"], key: string): KeyLocation => ({
    kind,
    label: kind,
    role: "agent",
    surface: "claude-code",
    key,
    rewritable: true,
  });
  const ACTIVE: KeyState = { state: "active", agentType: "claude-code" };
  const diagnose = async (locations: KeyLocation[], hosts?: Record<string, "here" | "none" | "elsewhere">) => {
    const { diagnoseKeys } = await import("../src/lib/key-diagnosis.js");
    const states = new Map(locations.map((l) => [l.key, ACTIVE] as const));
    const ds = diagnoseKeys({ locations, states, instanceIdFor: () => "m-this", hosts: hosts ? new Map(Object.entries(hosts)) : undefined });
    return ds.find((d) => d.surface === "claude-code")!;
  };

  it("26 Nov: agentKeys holds the computer-less agent's key, Claude Code's MCP holds this computer's → this computer's is spread", async () => {
    const d = await diagnose([loc("agent-key-by-pod", "k-none"), loc("claude-mcp-header", "k-here")], { "k-none": "none", "k-here": "here" });
    expect(d.code).toBe("stale_copies");
    expect(d.action).toBe("rewrite");
    expect(d.key).toBe("k-here");
    expect(d.locations.map((l) => l.key)).toEqual(["k-none"]);
    expect(d.lines.join(" ")).toContain("an agent on no computer");
  });

  it("without host answers (older pod, not enrolled): today's rule, the CLI config's copy wins", async () => {
    const d = await diagnose([loc("agent-key-by-pod", "k-none"), loc("claude-mcp-header", "k-here")]);
    expect(d.key).toBe("k-none");
  });

  it("a computer-less agent's key is never spread over another computer's agent: this computer gets its own key", async () => {
    const d = await diagnose([loc("agent-key-by-pod", "k-none"), loc("claude-mcp-header", "k-copied")], { "k-none": "none", "k-copied": "elsewhere" });
    expect(d.code).toBe("not_on_this_computer");
    expect(d.action).toBe("reprovision");
    expect(d.key).toBeUndefined();
  });

  it("checkKeyHealth asks where each of TWO working keys' agents run, with this computer's id", async () => {
    const pod = await import("../src/lib/pod.js");
    pod.setSurfaceAgentKey("claude-code", { hubApiKey: "k-none", agentUserId: "agent-3b4dd1", podUrl: POD });
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { SYNAP_POD_URL: POD, SYNAP_HUB_API_KEY: "k-here" } })
    );
    const fetch = podStub({ principals: { "k-none": agentOn("agent-3b4dd1", null), "k-here": agentOn("agent-claude", COMPUTER_ID) } });
    const { checkKeyHealth } = await import("../src/lib/key-doctor.js");
    const report = await checkKeyHealth(POD, {
      home,
      envKey: undefined,
      envPodUrl: undefined,
      fetch,
      computer: { computerKey: "computer-key", computerId: COMPUTER_ID },
    });
    const d = report.diagnoses.find((x) => x.surface === "claude-code")!;
    expect(d.code).toBe("stale_copies");
    expect(d.key).toBe("k-here");
    expect(calls.filter((c) => c.url.endsWith("/users/me")).map((c) => c.auth).sort()).toEqual(["k-here", "k-none"]);
  });

  it("one working key: the pod is not asked where it runs", async () => {
    const pod = await import("../src/lib/pod.js");
    pod.setSurfaceAgentKey("claude-code", { hubApiKey: "k-one", agentUserId: "agent-claude", podUrl: POD });
    const fetch = podStub({ principals: {} });
    const { checkKeyHealth } = await import("../src/lib/key-doctor.js");
    await checkKeyHealth(POD, { home, envKey: undefined, envPodUrl: undefined, fetch, computer: { computerKey: "computer-key", computerId: COMPUTER_ID } });
    expect(calls.filter((c) => c.url.endsWith("/users/me"))).toHaveLength(0);
  });
});
