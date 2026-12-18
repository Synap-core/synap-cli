/**
 * A run works the session it was handed, and says so on its writes (finding
 * 5913b741: Hermes's files for session 315206f2 were filed in session 972e0c2a,
 * a session the pod grouped for its key, so the handed session's page never
 * showed them).
 *
 * Two doors reach the pod from a run, and each is pinned here:
 *   - the `synap` CLI the run calls (`synap upload`, any hub write): the run's
 *     environment names the session (`SYNAP_SESSION_ID`, which the CLI sends as
 *     `X-Session-Id` before any lens), whatever the worker itself inherited;
 *   - the run's own MCP calls: the prompt names the session for every write
 *     (`sessionWritesLine`), for a program engine (whose MCP client carries no
 *     conversation) and a Claude run alike.
 * A stubbed pod, a fake program (it writes its environment and arguments down),
 * a real state file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import type { RunClaim } from "./worker-claim.js";
import type { WorkerEngine } from "./worker-engine.js";
import { buildWorkFolderPrompt, buildWorkerPrompt, createWorker, RUN_SESSION_ENV, sessionWritesLine } from "./worker.js";
import { WOKEN_FOR_ENV } from "./waker-env.js";

const S = "5913b741-0000-4000-8000-000000000001";
const OTHER = "972e0c2a-0000-4000-8000-000000000002";
const AGENT = "run-session-test";

let home: string;
let oldHome: string | undefined;
let oldSession: string | undefined;
const workers: Array<{ stop(): void }> = [];

beforeEach(() => {
  oldHome = process.env.HOME;
  oldSession = process.env[RUN_SESSION_ENV];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wrs-home-")));
  process.env.HOME = home;
});

afterEach(() => {
  for (const w of workers.splice(0)) w.stop();
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  if (oldSession === undefined) delete process.env[RUN_SESSION_ENV];
  else process.env[RUN_SESSION_ENV] = oldSession;
});

/** A pod that hands S, a work-folder session with a room; `item` adds to its handed item (a pod's `signalAt`). */
function pod(item: Record<string, unknown> = {}): McpCallClient {
  return {
    async call(tool) {
      if (tool === "synap_orient") {
        return {
          isError: false,
          text: JSON.stringify({ startHere: { handedToYou: { count: 1, items: [{ id: S, goal: "Minerve en 2D", ...item }] } } }),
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

/** A program engine (Hermes): it writes the session its environment names, and its prompt, then exits. */
function hermes(): WorkerEngine {
  const bin = path.join(home, "fake-hermes.sh");
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s' "$${RUN_SESSION_ENV}" > "${home}/run-session.txt"\nprintf '%s' "$3" > "${home}/run-prompt.txt"\necho "WORKER-RESULT: done — ok"\nexit 0\n`,
    { mode: 0o755 }
  );
  return {
    kind: "program",
    template: "hermes",
    program: "hermes",
    programPath: bin,
    wake: { program: "hermes", args: ["chat", "-q", "{prompt}"], params: {}, envStrip: [] },
  } as unknown as WorkerEngine;
}

describe("a run works the session it was handed (finding 5913b741)", () => {
  it("a program engine's run: its environment names the handed session to the synap CLI, over one the worker inherited, and its prompt names it for every write", async () => {
    // The worker's own environment named another session (a bridge, a terminal lens): never the run's.
    process.env[RUN_SESSION_ENV] = OTHER;
    const w = createWorker(
      { agent: AGENT, cwd: home, protocols: "code,work-folder", workRoot: path.join(home, "work"), engine: hermes() },
      {
        mcp: pod(),
        podUrl: "https://pod.example",
        apiKey: "k",
        selfAgentId: "self",
        claim: async (): Promise<RunClaim> => ({ kind: "claimed", epoch: 1 }),
        say: () => {},
      }
    );
    workers.push(w);
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();
    expect(fs.readFileSync(path.join(home, "run-session.txt"), "utf8")).toBe(S);
    expect(fs.readFileSync(path.join(home, "run-prompt.txt"), "utf8")).toContain(`passes sessionId: "${S}"`);
  });

  it("both kickoff prompts carry the line, so a Claude run names it too", () => {
    const line = sessionWritesLine(S);
    expect(line).toContain(`sessionId: "${S}"`);
    expect(buildWorkFolderPrompt({ sessionId: S, goal: "g", agentName: "hermes", workDir: "/w", mcpServer: "m" })).toContain(line);
    expect(buildWorkerPrompt({ sessionId: S, goal: "g", agentName: "cc", cwd: "/w", mcpServer: "m" })).toContain(line);
  });
});

describe("a question ends the run when the pod restarts it on the answer (plan c9b5b7ac D4a)", () => {
  const promptOf = async (item: Record<string, unknown>, once = false) => {
    fs.rmSync(path.join(home, ".synap", "worker", AGENT), { recursive: true, force: true }); // a fresh worker state each time
    const w = createWorker(
      { agent: AGENT, cwd: home, protocols: "code,work-folder", workRoot: path.join(home, "work"), engine: hermes(), once },
      {
        mcp: pod(item),
        podUrl: "https://pod.example",
        apiKey: "k",
        selfAgentId: "self",
        claim: async (): Promise<RunClaim> => ({ kind: "claimed", epoch: 1 }),
        say: () => {},
      }
    );
    workers.push(w);
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();
    return fs.readFileSync(path.join(home, "run-prompt.txt"), "utf8");
  };

  it("a pod that sends signalAt: the run is told to end blocked once it asked, never to wait for the answer", async () => {
    const p = await promptOf({ signalAt: null });
    expect(p).toContain("Then do not wait in this run");
    expect(p).not.toContain("synap_wait_for_answer");
  });

  it("an older pod (no signalAt): the run waits for the answer in it, as before", async () => {
    const p = await promptOf({});
    expect(p).toContain("synap_wait_for_answer");
    expect(p).not.toContain("Then do not wait in this run");
  });

  it("a --once worker started by hand: nothing here starts it again, so it waits; one the waker started ends", async () => {
    const saved = process.env[WOKEN_FOR_ENV];
    try {
      delete process.env[WOKEN_FOR_ENV];
      expect(await promptOf({ signalAt: null }, true)).toContain("synap_wait_for_answer");
      process.env[WOKEN_FOR_ENV] = JSON.stringify({ name: AGENT, sessions: [S] });
      expect(await promptOf({ signalAt: null }, true)).toContain("Then do not wait in this run");
    } finally {
      if (saved === undefined) delete process.env[WOKEN_FOR_ENV];
      else process.env[WOKEN_FOR_ENV] = saved;
    }
  });
});
