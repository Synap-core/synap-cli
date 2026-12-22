/**
 * `synap worker` protocols, driven end to end through `createWorker`: a fake
 * `claude` binary (a real child process speaking stream-json) records the
 * directory it ran in, its prompt and its tools; a stubbed pod MCP serves the
 * sessions. What is asserted is what the worker DID with each kind of session.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorker, refusedProtocolLine, WORK_FOLDER_EXTRA_TOOLS } from "../src/commands/worker.js";
import { parseProtocols, refusedSessionIds } from "../src/commands/worker-state.js";
import { REWAKE_MS } from "../src/commands/worker-timeouts.js";
import type { McpCallClient } from "../src/lib/mcp-call.js";

/** Code runs need agent GitHub access, never the person's login (decision proposal 8439805b): a fake App. */
const TEST_APP = { get: async () => "ghs_test" };

const CODE = "33333333-3333-4333-8333-333333333333";
const RUN = "44444444-4444-4444-8444-444444444444";
const CLAUDE_SID = "c2c2c2c2-0000-4000-8000-000000000002";

let tmp: string;
let fakeLog: string;
let fakeClaude: string;

/** A `claude -p` stand-in that finishes at once and logs where it ran. */
const FAKE = `#!/usr/bin/env node
const fs = require("fs");
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.SYNAP_FAKE_CLAUDE_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const r = argv.indexOf("--resume");
out({ type: "system", subtype: "init", session_id: r >= 0 ? argv[r + 1] : "${CLAUDE_SID}" });
out({ type: "result", subtype: "success", is_error: false, result: "WORKER-RESULT: blocked — waiting on the person" });
`;

const fakeRuns = () =>
  fs.existsSync(fakeLog)
    ? fs.readFileSync(fakeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; cwd: string })
    : [];

const outcomes = { status: "ok", outcomes: [] };
/** An ad-hoc code hand-off (the pod declares it code), and a Produce Content run (content-os.yaml shape). */
const SESSIONS: Record<string, Record<string, unknown>> = {
  [CODE]: { id: CODE, goal: "fix the bug", playbookId: null, work: "code", channelId: "room-code" },
  [RUN]: {
    id: RUN,
    goal: "Produce Content for Launch reel",
    playbookId: "pb-produce-content",
    subjectEntityId: "post-1",
    channelId: "room-run",
    metadata: { prompt: "Produce content…", params: { post: "post-1", platform: "instagram", format: "video" } },
    stages: [{ key: "draft", expectedOutputs: [{ kind: "content-composition", label: "Composition" }] }],
  },
};

function stubPod(handed: string[], room: Record<string, unknown[]> = {}): McpCallClient {
  return {
    async call(tool, args = {}) {
      if (tool === "synap_orient") {
        const items = handed.map((id) => ({ id, goal: SESSIONS[id].goal }));
        return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: items.length, items } } }) };
      }
      if (tool === "synap_get_session") {
        return { isError: false, text: JSON.stringify({ session: SESSIONS[args.sessionId as string], outcomes }) };
      }
      if (tool === "synap_get_thread_context") {
        return { isError: false, text: JSON.stringify({ messages: room[args.threadId as string] ?? [] }) };
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "worker-protocol-"));
  fakeLog = path.join(tmp, "fake-claude.log");
  fakeClaude = path.join(tmp, "fake-claude.cjs");
  fs.writeFileSync(fakeClaude, FAKE, { mode: 0o755 });
  fs.rmSync(path.join(os.homedir(), ".synap"), { recursive: true, force: true });
  vi.stubEnv("SYNAP_FAKE_CLAUDE_LOG", fakeLog);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the worker picks the protocol per session", () => {
  it("a playbook run works in its own folder under the work root, with the work-folder prompt and skills", async () => {
    const code = path.join(tmp, "code");
    const workRoot = path.join(tmp, "synap-work");
    fs.mkdirSync(code);
    const w = createWorker(
      { agent: "proto1", claudeBin: fakeClaude, cwd: code, workRoot, maxParallel: "2" },
      { mcp: stubPod([CODE, RUN]), podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();

    const runs = fakeRuns();
    expect(runs).toHaveLength(2);
    const byPrompt = (s: string) => runs.find((r) => r.argv[1].includes(`Session: ${s}`))!;

    // The ad-hoc hand-off: the code protocol, in a folder of its own under the
    // repo (#41: one worktree folder per code run, removed when it ends clean).
    const c = byPrompt(CODE);
    expect(c.cwd).toBe(path.join(fs.realpathSync(code), ".worker-trees", CODE.slice(0, 8)));
    expect(c.argv[1]).toContain(`git worktree on a branch named devbox/${CODE.slice(0, 8)}-<slug>`);
    expect(c.argv).not.toContain("Skill");
    expect(w.state.runs[CODE]).toMatchObject({ protocol: "code" });
    expect(w.state.runs[CODE].workDir).toBeUndefined();

    // The playbook run: its own folder, created owner-only; no git; slot asks.
    const folder = path.join(workRoot, RUN);
    const r = byPrompt(RUN);
    expect(fs.realpathSync(r.cwd)).toBe(fs.realpathSync(folder));
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(r.argv[1]).toContain(`Work folder: ${folder}`);
    expect(r.argv[1]).toContain("synap_wait_for_answer");
    expect(r.argv[1]).not.toContain("worktree");
    expect(r.argv).toEqual(expect.arrayContaining(WORK_FOLDER_EXTRA_TOOLS));
    expect(w.state.runs[RUN]).toMatchObject({ protocol: "work-folder", workDir: folder, status: "done" });
  });

  it("every Claude run, code and work-folder alike, connects only its own MCP config (--strict-mcp-config)", async () => {
    const code = path.join(tmp, "code");
    fs.mkdirSync(code);
    const w = createWorker(
      { agent: "strict1", claudeBin: fakeClaude, cwd: code, workRoot: path.join(tmp, "synap-work"), maxParallel: "2" },
      { mcp: stubPod([CODE, RUN]), podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    const runs = fakeRuns();
    expect(runs).toHaveLength(2);
    for (const r of runs) {
      const at = r.argv.indexOf("--strict-mcp-config");
      expect(at).toBeGreaterThan(-1);
      expect(r.argv[at + 1]).toBe("--mcp-config");
    }
  });

  it("an answer in the room resumes a work-folder run IN ITS FOLDER (Claude finds the conversation by its cwd)", async () => {
    const workRoot = path.join(tmp, "synap-work");
    const room: Record<string, unknown[]> = {};
    const w = createWorker(
      { agent: "proto2", claudeBin: fakeClaude, cwd: tmp, workRoot },
      { mcp: stubPod([RUN], room), podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    // The person answers the slot's ask: the pod posts the answer in the room.
    room["room-run"] = [
      { id: "m1", content: "Cut it to 30 seconds", timestamp: new Date(Date.now() + 60_000).toISOString(), authorType: "human" },
    ];
    await w.tick();
    await w.waitForChildren();

    const runs = fakeRuns();
    expect(runs).toHaveLength(2);
    expect(runs[1].argv.slice(runs[1].argv.indexOf("--resume"), runs[1].argv.indexOf("--resume") + 2)).toEqual(["--resume", CLAUDE_SID]);
    expect(runs[1].argv[1]).toContain("Cut it to 30 seconds");
    expect(fs.realpathSync(runs[1].cwd)).toBe(fs.realpathSync(path.join(workRoot, RUN)));
    expect(w.state.runs[RUN]).toMatchObject({ protocol: "work-folder", resumes: 1 });
  });

  it("a session that cannot be read is not launched — never run as code by default", async () => {
    const said: string[] = [];
    const mcp: McpCallClient = {
      async call(tool) {
        if (tool === "synap_orient") {
          return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: 1, items: [{ id: RUN, goal: "g" }] } } }) };
        }
        return { isError: false, text: JSON.stringify({ outcomes, session: null }) };
      },
    };
    const w = createWorker(
      { agent: "proto3", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work") },
      { mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: (l) => said.push(l) }
    );
    await w.tick();
    await w.waitForChildren();
    expect(fakeRuns()).toEqual([]);
    expect(w.state.runs[RUN]).toBeUndefined();
    expect(said.join("\n")).toContain("could not read how to run it");
  });
});

/** A pod that also records posts and counts session reads; DESIGN carries a design outcome. */
const DESIGN = "55555555-5555-4555-8555-555555555555";
function recordingPod(handed: string[], room: Record<string, unknown[]> = {}) {
  const posts: Array<Record<string, unknown>> = [];
  const reads: string[] = [];
  const sessions: Record<string, Record<string, unknown>> = {
    ...SESSIONS,
    [DESIGN]: { id: DESIGN, goal: "design the page", playbookId: null, channelId: "room-design" },
  };
  const mcp: McpCallClient = {
    async call(tool, args = {}) {
      if (tool === "synap_orient") {
        const items = handed.map((id) => ({ id, goal: sessions[id].goal }));
        return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: items.length, items } } }) };
      }
      if (tool === "synap_get_session") {
        const id = args.sessionId as string;
        reads.push(id);
        const o = id === DESIGN ? { status: "ok", outcomes: [{ key: "d", kind: "design", label: "Design" }] } : outcomes;
        return { isError: false, text: JSON.stringify({ session: sessions[id], outcomes: o }) };
      }
      if (tool === "synap_get_thread_context") {
        return { isError: false, text: JSON.stringify({ messages: room[args.threadId as string] ?? [] }) };
      }
      if (tool === "synap_post_message") {
        posts.push(args);
        return { isError: false, text: JSON.stringify({ success: true }) };
      }
      if (tool === "synap_update_session") return { isError: false, text: "{}" };
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  return { mcp, posts, reads };
}

describe("--protocols: a computer takes only the runs it is for", () => {
  it("parses the list; an unknown or empty one is refused, never widened", () => {
    expect([...parseProtocols(undefined)].sort()).toEqual(["code", "work-folder"]);
    expect([...parseProtocols("work-folder")]).toEqual(["work-folder"]);
    expect([...parseProtocols(" code , work-folder ")].sort()).toEqual(["code", "work-folder"]);
    expect(() => parseProtocols("workfolder")).toThrow(/--protocols takes code, work-folder/);
    expect(() => parseProtocols(" , ")).toThrow(/--protocols/);
  });

  it("work-folder only: the playbook run launches; a code and a design session never do, and each room is told once", async () => {
    const said: string[] = [];
    const pod = recordingPod([CODE, DESIGN, RUN]);
    const w = createWorker(
      { agent: "proto-wf", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work"), maxParallel: "3", protocols: "work-folder" },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: (l) => said.push(l) }
    );
    await w.tick();
    await w.waitForChildren();
    await w.tick();
    await w.waitForChildren();

    const runs = fakeRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].argv[1]).toContain(`Session: ${RUN}`);
    expect(w.state.runs[RUN]).toMatchObject({ protocol: "work-folder" });
    expect(w.state.runs[CODE]).toBeUndefined();
    expect(w.state.runs[DESIGN]).toBeUndefined();

    // One line per refused room, across ticks; the refused sessions are read once.
    const refusedPosts = pod.posts.filter((p) => p.channelId === "room-code" || p.channelId === "room-design");
    expect(refusedPosts).toHaveLength(2);
    for (const p of refusedPosts) {
      expect(p.content).toBe(refusedProtocolLine("code", new Set(["work-folder"])));
      expect(p.idempotencyKey).toMatch(/^worker-refused:proto-wf:/);
    }
    expect(pod.reads.filter((id) => id === CODE)).toHaveLength(1);
    expect(pod.reads.filter((id) => id === DESIGN)).toHaveLength(1);
    expect(said.join("\n")).toContain("takes work-folder runs only");
  });

  it("a refusal is kept: the next worker process (a --once worker the waker starts) neither reads nor refuses it again; one that takes it runs it", async () => {
    const opts = { agent: "proto-keep", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work"), protocols: "work-folder" };
    const deps = (mcp: McpCallClient) => ({ mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} });
    const first = recordingPod([CODE]);
    const w1 = createWorker(opts, deps(first.mcp));
    await w1.tick();
    await w1.waitForChildren();
    expect(first.posts).toHaveLength(1);
    expect(Object.keys(w1.state.refused ?? {})).toEqual([CODE]);
    // What the waker reads: refused for a worker that takes work-folder only, not for one that takes code.
    expect([...refusedSessionIds("proto-keep", parseProtocols("work-folder"))]).toEqual([CODE]);
    expect([...refusedSessionIds("proto-keep", parseProtocols(undefined))]).toEqual([]);

    const second = recordingPod([CODE]);
    const w2 = createWorker(opts, deps(second.mcp));
    await w2.tick();
    await w2.waitForChildren();
    expect(second.reads).toEqual([]);
    expect(second.posts).toEqual([]);

    const third = recordingPod([CODE]);
    const w3 = createWorker({ ...opts, protocols: undefined }, deps(third.mcp));
    expect(w3.state.refused).toEqual({});
    await w3.tick();
    await w3.waitForChildren();
    expect(fakeRuns()).toHaveLength(1);
    expect(fakeRuns()[0].argv[1]).toContain(`Session: ${CODE}`);
  });

  it("a refusal stands for REWAKE_MS: an expired one is read again (and re-stamped, still refused) and is wakeable; a fresh one is not read", async () => {
    const agentName = "proto-expire";
    const old = new Date(Date.now() - REWAKE_MS - 60_000).toISOString();
    const fresh = new Date().toISOString();
    const file = path.join(os.homedir(), ".synap", "worker", agentName, "state.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ runs: {}, refused: { [CODE]: { protocol: "code", at: old }, [DESIGN]: { protocol: "code", at: fresh } } }));
    // The waker wakes for the expired one only.
    expect([...refusedSessionIds(agentName, parseProtocols("work-folder"))]).toEqual([DESIGN]);

    const pod = recordingPod([CODE, DESIGN]);
    const w = createWorker(
      { agent: agentName, claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work"), maxParallel: "2", protocols: "work-folder" },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    expect(pod.reads).toEqual([CODE]);
    expect(pod.posts.map((p) => p.channelId)).toEqual(["room-code"]);
    expect(Date.parse(w.state.refused![CODE].at)).toBeGreaterThan(Date.parse(old));
    expect(w.state.refused![DESIGN].at).toBe(fresh);
    expect(fakeRuns()).toEqual([]);
  });

  it("a refusal whose room post failed is not kept (the next process tells the room); one no longer handed is forgotten", async () => {
    const opts = { agent: "proto-blip", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work"), protocols: "work-folder" };
    const deps = (mcp: McpCallClient) => ({ mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} });
    const blip = recordingPod([CODE]);
    const refusing: McpCallClient = {
      call: async (tool, args, extras) =>
        tool === "synap_post_message" ? { isError: true, text: "post refused" } : blip.mcp.call(tool, args, extras),
    };
    const w1 = createWorker(opts, deps(refusing));
    await w1.tick();
    expect(w1.state.refused ?? {}).toEqual({});

    const next = recordingPod([CODE]);
    const w2 = createWorker(opts, deps(next.mcp));
    await w2.tick();
    expect(next.posts.map((p) => p.content)).toEqual([refusedProtocolLine("code", new Set(["work-folder"]))]);
    expect(Object.keys(w2.state.refused ?? {})).toEqual([CODE]);

    const gone = createWorker(opts, deps(recordingPod([]).mcp));
    await gone.tick();
    expect(gone.state.refused).toEqual({});
    expect([...refusedSessionIds("proto-blip", parseProtocols("work-folder"))]).toEqual([]);
  });

  it("work-folder only: an answer in the room never resumes a code run launched before the filter", async () => {
    const room: Record<string, unknown[]> = {};
    const before = createWorker(
      { agent: "proto-resume", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work") },
      { mcp: recordingPod([CODE], room).mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await before.tick();
    await before.waitForChildren();
    expect(fakeRuns()).toHaveLength(1);
    expect(before.state.runs[CODE]).toMatchObject({ protocol: "code" });

    room["room-code"] = [{ id: "m1", content: "Go on", timestamp: new Date(Date.now() + 60_000).toISOString(), authorType: "human" }];
    const after = createWorker(
      { agent: "proto-resume", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work"), protocols: "work-folder" },
      { mcp: recordingPod([CODE], room).mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await after.tick();
    await after.waitForChildren();
    expect(fakeRuns()).toHaveLength(1);
    expect(after.state.runs[CODE].resumes).toBeUndefined();
  });

  it("by default a worker still takes both protocols", async () => {
    const pod = recordingPod([CODE, RUN]);
    const w = createWorker(
      { agent: "proto-all", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "synap-work"), maxParallel: "2" },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    expect(fakeRuns()).toHaveLength(2);
    expect(pod.posts.filter((p) => String(p.content ?? "").startsWith("This computer's worker does not take"))).toHaveLength(0);
  });
});
