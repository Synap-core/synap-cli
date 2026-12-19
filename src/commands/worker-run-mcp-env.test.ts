/**
 * A program engine's run reaches the pod through the entry its template had
 * written in the program's own config (Codex: `[mcp_servers.synap-worker]` in
 * ~/.codex/config.toml, `url-env-headers`), never through the person's own
 * connector (Dogfood B 29995a71: Codex used the founder's OAuth `synap` entry,
 * which expired, and its run ended blocked). So the worker starts each program
 * run with the variables that entry reads: the agent's key and every run
 * header a Claude run gets in its file (conversation, process and its state,
 * session, runner), so the pod records a Codex runner row like Claude's. A
 * variable the run does not set is cleared, never inherited. The key is never
 * printed: what the program says is scrubbed of it.
 *
 * A stubbed pod, a fake program (it writes its environment down and prints the
 * key), a real state file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import { MCP_KEY_ENV, runEnvHeaders, runHeaderEnv } from "../lib/template-mcp.js";
import type { RunClaim } from "./worker-claim.js";
import type { WorkerEngine } from "./worker-engine.js";
import { createWorker } from "./worker.js";
import { RUN_MCP_SERVER } from "./worker-run-report.js";

const S = "29995a71-0000-4000-8000-000000000001";
const AGENT = "run-mcp-env-test";
const KEY = "plainagentkey4242424242";
const VARS = [MCP_KEY_ENV, ...runEnvHeaders().map(runHeaderEnv)];

let home: string;
let oldHome: string | undefined;
const saved: Record<string, string | undefined> = {};
const workers: Array<{ stop(): void }> = [];

beforeEach(() => {
  oldHome = process.env.HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wme-home-")));
  process.env.HOME = home;
  // A worker that inherited other values (a terminal, another run): never the run's.
  for (const v of VARS) {
    saved[v] = process.env[v];
    process.env[v] = "inherited";
  }
});

afterEach(() => {
  for (const w of workers.splice(0)) w.stop();
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

/** A pod that hands S, a work-folder session with a room; every call is kept. */
function pod(calls: Array<{ tool: string; args: unknown }>): McpCallClient {
  return {
    async call(tool, args) {
      calls.push({ tool, args });
      if (tool === "synap_orient") {
        return {
          isError: false,
          text: JSON.stringify({ startHere: { handedToYou: { count: 1, items: [{ id: S, goal: "Codex reaches the pod" }] } } }),
          headers: new Headers(),
        };
      }
      if (tool === "synap_get_session") {
        return {
          isError: false,
          text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1", work: "work-folder" }, outcomes: { status: "ok", outcomes: [] } }),
        };
      }
      return { isError: false, text: "{}" };
    },
  };
}

/** A program engine (Codex): it writes each variable down, its prompt too, and prints the key in its verdict. */
function codex(): WorkerEngine {
  const bin = path.join(home, "fake-codex.sh");
  const writes = VARS.map((v) => `printf '%s' "$${v}" > "${home}/env-${v}.txt"`).join("\n");
  fs.writeFileSync(
    bin,
    `#!/bin/sh\n${writes}\nprintf '%s' "$3" > "${home}/run-prompt.txt"\necho "WORKER-RESULT: done — used $${MCP_KEY_ENV}"\nexit 0\n`,
    { mode: 0o755 }
  );
  return {
    kind: "program",
    template: "codex",
    program: "codex",
    programPath: bin,
    wake: { program: "codex", args: ["exec", "--skip-git-repo-check", "{prompt}"], params: {}, envStrip: [] },
  } as unknown as WorkerEngine;
}

describe("a program run is started with what its template's MCP entry reads (Dogfood B 29995a71)", () => {
  it("the agent's key and every header a Claude run sends, over what the worker inherited; the prompt names the entry's server", async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    const w = createWorker(
      { agent: AGENT, cwd: home, protocols: "code,work-folder", workRoot: path.join(home, "work"), engine: codex() },
      {
        mcp: pod(calls),
        podUrl: "https://pod.example",
        apiKey: KEY,
        selfAgentId: "self",
        claim: async (): Promise<RunClaim> => ({ kind: "claimed", epoch: 1 }),
        say: () => {},
      }
    );
    workers.push(w);
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();
    const read = (v: string) => fs.readFileSync(path.join(home, `env-${v}.txt`), "utf8");

    expect(read(MCP_KEY_ENV)).toBe(KEY);
    expect(read("SYNAP_MCP_SESSION")).toBe(S);
    // The launch's process identity, `<host>:<pid>:<startedAtMs>`, this worker's, and its state.
    expect(read("SYNAP_MCP_PROCESS")).toMatch(new RegExp(`:${process.pid}:\\d+$`));
    expect(read("SYNAP_MCP_RUNNER_STATE")).toBe("busy");
    // A program engine's conversation names its template (`codex:<uuid>`), never claude-code.
    expect(read("SYNAP_MCP_CONVERSATION")).toMatch(/^codex:[0-9a-f-]{36}$/);
    expect(read("SYNAP_MCP_RUNNER")).toMatch(/^synap-worker\//);
    expect(read("SYNAP_MCP_CLIENT")).toMatch(/^synap-worker\//);
    // Not a --once worker, and no model known yet: those variables are cleared, never the inherited value.
    expect(read("SYNAP_MCP_RUNNER_MODE")).toBe("");
    expect(read("SYNAP_MCP_MODEL")).toBe("");
    // The server the prompt names is the one every template entry is written under (`writeTemplateMcp`).
    expect(fs.readFileSync(path.join(home, "run-prompt.txt"), "utf8")).toContain(`MCP server "${RUN_MCP_SERVER}"`);
  });

  it("never prints the key: what the program said reaches the room and the state file scrubbed of it", async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    const w = createWorker(
      { agent: AGENT, cwd: home, protocols: "code,work-folder", workRoot: path.join(home, "work"), engine: codex() },
      {
        mcp: pod(calls),
        podUrl: "https://pod.example",
        apiKey: KEY,
        selfAgentId: "self",
        claim: async (): Promise<RunClaim> => ({ kind: "claimed", epoch: 1 }),
        say: () => {},
      }
    );
    workers.push(w);
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();
    // Non-vacuous: the program printed it in its verdict, which reads masked.
    const state = fs.readFileSync(path.join(home, ".synap", "worker", AGENT, "state.json"), "utf8");
    expect(state).toContain("used ***");
    expect(state).not.toContain(KEY);
    expect(JSON.stringify(calls)).not.toContain(KEY);
  });
});
