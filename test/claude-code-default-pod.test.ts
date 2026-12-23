/**
 * Connecting a second pod never takes over Claude Code's pod (23 Dec 2026).
 *
 * `~/.claude/settings.json` `env` is ONE pod for every Claude Code session on
 * the computer, re-read while they run. `synap connect` to a test pod rewrote
 * it while `activePod` stayed `perso`: every open session, and its deploy
 * hook, moved onto the test pod mid-session.
 *
 * Driven through the REAL `writeClaudeCodeEnv` against a stubbed pod, on a
 * temp HOME (test/setup/temp-home.ts), with a real `~/.synap/config.json`
 * whose default pod is A and a `settings.json` already on A.
 *
 * The same for `agentKeys[<surface>]` in config.json, the key the synap-bridge
 * hooks read: it stays on the default pod.
 *
 * Not covered: the MCP registration (`writeMcp: false` here: it shells out to
 * `claude mcp add`); the `synap pods use` command itself (only the
 * `makeDefault` flag it passes).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POD_A = "https://pod-a.example.test";
const POD_B = "https://pod-b.example.test";

let home: string;

function podStub() {
  return vi.fn(async (url: string) => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.endsWith("/api/hub/users/me")) return json({ id: new URL(url).origin === POD_B ? "human-b" : "human-a" });
    if (url.endsWith("/api/hub/auth/key-state")) return json({ state: "active" });
    if (url.endsWith("/api/hub/auth/status")) return json({ userId: "agent-1" });
    if (url.includes("/governance")) return json({ posture: null, configured: true });
    if (url.endsWith("/api/hub/workspaces/enroll-agent")) return json({ enrolled: [] });
    return new Response("not found", { status: 404 });
  });
}

const settingsFile = () => path.join(home, ".claude", "settings.json");
const configJson = () => JSON.parse(fs.readFileSync(path.join(home, ".synap", "config.json"), "utf8"));
const settingsEnv = () => JSON.parse(fs.readFileSync(settingsFile(), "utf8")).env;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "synap-default-pod-"));
  vi.stubEnv("HOME", home);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.resetModules();
  // The person's default pod is A, and Claude Code is on A.
  fs.mkdirSync(path.join(home, ".synap"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".synap", "config.json"),
    JSON.stringify({
      activePod: "perso",
      pods: {
        perso: { podUrl: POD_A, hubApiKey: "human-a-key", agentUserId: "" },
        test: { podUrl: POD_B, hubApiKey: "human-b-key", agentUserId: "" },
      },
      agentKeys: { "claude-code": { hubApiKey: "agent-a-key", agentUserId: "agent-1", podUrl: POD_A } },
    })
  );
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(
    settingsFile(),
    JSON.stringify({
      env: { SYNAP_POD_URL: POD_A, SYNAP_HUB_API_KEY: "agent-a-key", SYNAP_USER_ID: "human-a", OTHER: "kept" },
      hooks: { Stop: [] },
    })
  );
  vi.stubGlobal("fetch", podStub());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("writeClaudeCodeEnv keeps Claude Code on its default pod", () => {
  it("connecting a second pod leaves settings.json env on the default pod", async () => {
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    const { writeClaudeCodeEnv } = await import("../src/lib/targets.js");
    presetApprovedKey("claude-code", { hubApiKey: "agent-b-key", agentUserId: "agent-1" });
    await writeClaudeCodeEnv({ podUrl: POD_B, apiKey: "human-b-key", unattended: true }, { writeMcp: false });
    expect(settingsEnv()).toEqual({
      SYNAP_POD_URL: POD_A,
      SYNAP_HUB_API_KEY: "agent-a-key",
      SYNAP_USER_ID: "human-a",
      OTHER: "kept",
    });
  });

  it("the second pod's agent key is still saved, for that pod only", async () => {
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    const { writeClaudeCodeEnv } = await import("../src/lib/targets.js");
    const { getSurfaceAgentKey } = await import("../src/lib/pod.js");
    presetApprovedKey("claude-code", { hubApiKey: "agent-b-key", agentUserId: "agent-1" });
    await writeClaudeCodeEnv({ podUrl: POD_B, apiKey: "human-b-key", unattended: true }, { writeMcp: false });
    expect(getSurfaceAgentKey("claude-code", POD_B)?.hubApiKey).toBe("agent-b-key");
  });

  it("the default key slot the bridge reads stays on the default pod", async () => {
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    const { writeClaudeCodeEnv } = await import("../src/lib/targets.js");
    presetApprovedKey("claude-code", { hubApiKey: "agent-b-key", agentUserId: "agent-1" });
    await writeClaudeCodeEnv({ podUrl: POD_B, apiKey: "human-b-key", unattended: true }, { writeMcp: false });
    expect(configJson().agentKeys["claude-code"]).toMatchObject({ podUrl: POD_A, hubApiKey: "agent-a-key" });
  });

  it("a deliberate switch (synap pods use) moves Claude Code to that pod", async () => {
    // `synap pods use test` switches activePod first, then writes with makeDefault.
    const cfgFile = path.join(home, ".synap", "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ ...configJson(), activePod: "test" }));
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    const { writeClaudeCodeEnv } = await import("../src/lib/targets.js");
    presetApprovedKey("claude-code", { hubApiKey: "agent-b-key", agentUserId: "agent-1" });
    await writeClaudeCodeEnv(
      { podUrl: POD_B, apiKey: "human-b-key", unattended: true },
      { writeMcp: false, makeDefault: true }
    );
    expect(settingsEnv()).toMatchObject({ SYNAP_POD_URL: POD_B, SYNAP_HUB_API_KEY: "agent-b-key", OTHER: "kept" });
    expect(configJson().agentKeys["claude-code"].podUrl).toBe(POD_B);
  });

  it("reconnecting the default pod refreshes its key (positive control)", async () => {
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    const { writeClaudeCodeEnv } = await import("../src/lib/targets.js");
    presetApprovedKey("claude-code", { hubApiKey: "agent-a-new", agentUserId: "agent-1" });
    await writeClaudeCodeEnv({ podUrl: `${POD_A}/`, apiKey: "human-a-key", unattended: true }, { writeMcp: false });
    expect(settingsEnv()).toMatchObject({ SYNAP_POD_URL: `${POD_A}/`, SYNAP_HUB_API_KEY: "agent-a-new" });
  });

  it("a settings.json with no pod yet takes the connected pod", async () => {
    fs.writeFileSync(settingsFile(), JSON.stringify({ env: { OTHER: "kept" } }));
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    const { writeClaudeCodeEnv } = await import("../src/lib/targets.js");
    presetApprovedKey("claude-code", { hubApiKey: "agent-b-key", agentUserId: "agent-1" });
    await writeClaudeCodeEnv({ podUrl: POD_B, apiKey: "human-b-key", unattended: true }, { writeMcp: false });
    expect(settingsEnv()).toMatchObject({ SYNAP_POD_URL: POD_B, SYNAP_HUB_API_KEY: "agent-b-key" });
  });

  it("the default pod set for Claude Code alone (surfaces) wins over activePod", async () => {
    const cfgFile = path.join(home, ".synap", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, surfaces: { "claude-code": "test" } }));
    const { presetApprovedKey } = await import("../src/lib/batch-approval.js");
    const { writeClaudeCodeEnv } = await import("../src/lib/targets.js");
    presetApprovedKey("claude-code", { hubApiKey: "agent-b-key", agentUserId: "agent-1" });
    await writeClaudeCodeEnv({ podUrl: POD_B, apiKey: "human-b-key", unattended: true }, { writeMcp: false });
    expect(settingsEnv()).toMatchObject({ SYNAP_POD_URL: POD_B });
  });
});

describe("setSurfaceAgentKey keeps each surface's default slot on its default pod", () => {
  it("a second pod's key goes to agentKeysByPod only", async () => {
    const { setSurfaceAgentKey } = await import("../src/lib/pod.js");
    setSurfaceAgentKey("codex", { hubApiKey: "codex-a", agentUserId: "x", podUrl: POD_A });
    setSurfaceAgentKey("codex", { hubApiKey: "codex-b", agentUserId: "x", podUrl: POD_B });
    expect(configJson().agentKeys.codex).toMatchObject({ podUrl: POD_A, hubApiKey: "codex-a" });
    expect(configJson().agentKeysByPod.codex[POD_B].hubApiKey).toBe("codex-b");
  });

  it("an empty slot, the same pod, or the default pod writes it (positive control)", async () => {
    const { setSurfaceAgentKey } = await import("../src/lib/pod.js");
    setSurfaceAgentKey("codex", { hubApiKey: "codex-b", agentUserId: "x", podUrl: POD_B }); // empty slot
    expect(configJson().agentKeys.codex.hubApiKey).toBe("codex-b");
    setSurfaceAgentKey("codex", { hubApiKey: "codex-b2", agentUserId: "x", podUrl: `${POD_B}/` }); // same pod
    expect(configJson().agentKeys.codex.hubApiKey).toBe("codex-b2");
    setSurfaceAgentKey("codex", { hubApiKey: "codex-a", agentUserId: "x", podUrl: POD_A }); // the default pod
    expect(configJson().agentKeys.codex).toMatchObject({ podUrl: POD_A, hubApiKey: "codex-a" });
  });
});
