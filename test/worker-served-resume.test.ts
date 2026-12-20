/**
 * What the worker tells the pod, and what it does with a session handed back
 * to resume, driven end to end through `createWorker`: a fake `claude` binary
 * (a real child process speaking stream-json) and a stubbed pod MCP that
 * records every call with its headers.
 *
 *   - its orient poll carries the served stamp (`X-Synap-Runner:
 *     synap-worker/<version>`, wave contract 3), and so do its runs (their
 *     config and their end report, wave W2: which program launched them);
 *     no other call of the worker does;
 *   - each run's MCP config names its process and says `busy`; when the
 *     process exits, the worker's calls say `ended` for that process;
 *   - a run's verdict lands on its session (one room line, the one open
 *     deliverable claimed on `done`), never through run capture, never a close;
 *   - a `resume` item never launches fresh: with a conversation it is resumed
 *     once per quiet period, with none nothing launches (contract 2).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_LIMIT_RESUMES,
  MAX_SETTLE_ATTEMPTS,
  RUN_KILL_GRACE_MS,
  RUN_HEARTBEAT_MS,
  createWorker,
  holdAgentWorker,
  waitForRuns,
  type ExecFn,
  type WorkerDeps,
} from "../src/commands/worker.js";
import { deadRunSentence, noVerdictLine } from "../src/commands/worker-run-report.js";
import type { RunRecord } from "../src/commands/worker-state.js";
import { processAlive, processStartedAt } from "../src/lib/process-group.js";
import { workerPidFile } from "../src/commands/worker-state.js";
import { DEFAULT_CLAUDE_RUN_TIMEOUT_MS, DEFAULT_RUN_TIMEOUT_MS } from "../src/commands/worker-timeouts.js";
import type { McpCallClient } from "../src/lib/mcp-call.js";

/** Code runs need agent GitHub access, never the person's login (decision proposal 8439805b): a fake App. */
const TEST_APP = { get: async () => "ghs_test" };

const VERSION = (JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";
const CLAUDE_SID = "c3c3c3c3-0000-4000-8000-000000000003";
/** The pod's own pattern for `X-Synap-Process` (request-write-context.ts, 0373). */
const POD_PROCESS_RE = /^([A-Za-z0-9._-]{1,255}):(\d{1,10}):(\d{10,14})$/;

let tmp: string;
let fakeLog: string;
let fakeClaude: string;

/**
 * A `claude -p` stand-in: logs its argv and mcp config, prints the verdict from $SYNAP_FAKE_VERDICT; $SYNAP_FAKE_HANG: never ends ("said": after a verdict).
 * $SYNAP_FAKE_EVENTS (a JSON array): printed after its init in place of the result, then it exits $SYNAP_FAKE_EXIT.
 * $SYNAP_FAKE_SIGNAL: it kills itself with that signal.
 * $SYNAP_FAKE_SILENT_EXIT: it exits with that code before printing anything (no init: a login failure, a broken install).
 */
const FAKE = `#!/usr/bin/env node
const fs = require("fs");
const argv = process.argv.slice(2);
const cfg = argv[argv.indexOf("--mcp-config") + 1];
fs.appendFileSync(process.env.SYNAP_FAKE_CLAUDE_LOG, JSON.stringify({ argv, mcp: JSON.parse(fs.readFileSync(cfg, "utf8")) }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const r = argv.indexOf("--resume");
if (process.env.SYNAP_FAKE_SILENT_EXIT) process.exit(Number(process.env.SYNAP_FAKE_SILENT_EXIT));
out({ type: "system", subtype: "init", session_id: r >= 0 ? argv[r + 1] : "${CLAUDE_SID}" });
if (process.env.SYNAP_FAKE_SIGNAL) {
  setTimeout(() => process.kill(process.pid, process.env.SYNAP_FAKE_SIGNAL), 100); // after its init is read
} else if (process.env.SYNAP_FAKE_EVENTS) {
  for (const ev of JSON.parse(process.env.SYNAP_FAKE_EVENTS)) out(ev);
  process.exitCode = Number(process.env.SYNAP_FAKE_EXIT || 0);
} else if (process.env.SYNAP_FAKE_HANG) {
  if (process.env.SYNAP_FAKE_HANG === "said") out({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "WORKER-RESULT: done — the cut is filed" }] } });
  setInterval(() => {}, 1000);
} else {
  const verdict = process.env.SYNAP_FAKE_VERDICT;
  out({ type: "result", subtype: "success", is_error: false, result: "Did it." + (verdict === "none" ? "" : "\\nWORKER-RESULT: " + verdict) });
  process.exitCode = Number(process.env.SYNAP_FAKE_EXIT || 0);
}
`;

type Run = { argv: string[]; mcp: { mcpServers: Record<string, { headers: Record<string, string> }> } };
const fakeRuns = (): Run[] =>
  fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Run) : [];

interface Call {
  tool: string;
  args: Record<string, unknown>;
  headers: Record<string, string>;
}

/**
 * A pod whose orient lists `handed` (mutable between ticks) and records every
 * call, and when each room post landed. `outcomesFailFrom`: from that
 * synap_get_session read on (1-based), the outcomes read says `unavailable`.
 * `blips`: the next N room posts throw like a dropped connection, `lost` before
 * they land, `unacked` after (the pod has the line, the worker never heard).
 * The room keeps one line per `idempotencyKey`, as the pod does (post-message.ts),
 * and the room read returns its lines as the worker agent's own (`self`).
 */
function stubPod(
  handed: { items: Array<Record<string, unknown>> },
  outcomes: Array<Record<string, unknown>> = [],
  outcomesFailFrom = Infinity,
  blips: { n: number; mode: "lost" | "unacked" } = { n: 0, mode: "lost" }
) {
  const calls: Call[] = [];
  let sessionReads = 0;
  const postedAt: string[] = [];
  const room = new Map<string, { id: string; content: string; timestamp: string; authorType: string; routedTeammateId: string }>();
  const mcp: McpCallClient = {
    async call(tool, args = {}, extras = {}) {
      calls.push({ tool, args, headers: extras.headers ?? {} });
      if (tool === "synap_orient") {
        return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: handed.items.length, items: handed.items } } }) };
      }
      if (tool === "synap_get_session") {
        const id = args.sessionId as string;
        const outcomesStatus = ++sessionReads >= outcomesFailFrom ? "unavailable" : "ok";
        return {
          isError: false,
          text: JSON.stringify({
            session: { id, goal: "g", playbookId: null, work: "code", channelId: `room-${id.slice(0, 8)}` },
            // The lean read (backend#932) says whose each outcome is and whether it was withdrawn.
            outcomes: {
              status: outcomesStatus,
              ...(outcomesStatus === "ok" ? { outcomes: outcomes.map((o) => ({ retired: false, ...o })) } : {}),
            },
          }),
        };
      }
      if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: [...room.values()] }) };
      if (tool === "synap_post_message") {
        if (blips.n > 0 && blips.mode === "lost") {
          blips.n--;
          throw new Error("fetch failed");
        }
        const key = String(args.idempotencyKey ?? `nokey-${calls.length}`);
        if (!room.has(key)) {
          const at = new Date().toISOString();
          room.set(key, { id: key, content: String(args.content), timestamp: at, authorType: "agent", routedTeammateId: "self" });
          postedAt.push(at);
        }
        if (blips.n > 0) {
          blips.n--;
          throw new Error("fetch failed");
        }
      }
      if (tool === "synap_post_message" || tool === "synap_update_session") return { isError: false, text: "{}" };
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  return { mcp, calls, postedAt, room };
}

const mk = (agent: string, mcp: McpCallClient, lines: string[] = [], extra: Partial<WorkerDeps> = {}) =>
  createWorker(
    { agent, claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work"), maxParallel: "3" },
    { mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: (l) => lines.push(l), ...extra }
  );

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "worker-served-"));
  fakeLog = path.join(tmp, "fake-claude.log");
  fakeClaude = path.join(tmp, "fake-claude.cjs");
  fs.writeFileSync(fakeClaude, FAKE, { mode: 0o755 });
  fs.rmSync(path.join(os.homedir(), ".synap"), { recursive: true, force: true });
  vi.stubEnv("SYNAP_FAKE_CLAUDE_LOG", fakeLog);
  vi.stubEnv("SYNAP_FAKE_VERDICT", "blocked — waiting on the person");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the served stamp rides on the orient poll only", () => {
  it("orient carries X-Synap-Runner: synap-worker/<version>, and the run's own calls; no other call does", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("served1", pod.mcp);
    await w.tick();
    await w.waitForChildren();

    const orient = pod.calls.filter((c) => c.tool === "synap_orient");
    expect(orient).toHaveLength(1);
    expect(orient[0].headers["X-Synap-Runner"]).toBe(`synap-worker/${VERSION}`);
    // The run's end report names the program that launched it, as the run's own config does.
    const ended = pod.calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended");
    expect(ended.length).toBeGreaterThan(0);
    for (const c of ended) expect(c.headers["X-Synap-Runner"]).toBe(`synap-worker/${VERSION}`);
    expect(fakeRuns()[0].mcp.mcpServers["synap-worker"].headers["X-Synap-Runner"]).toBe(`synap-worker/${VERSION}`);
    const others = pod.calls.filter((c) => c.tool !== "synap_orient" && !c.headers["X-Synap-Runner-State"]);
    expect(others.length).toBeGreaterThan(0);
    for (const c of others) expect(c.headers["X-Synap-Runner"]).toBeUndefined();
  });
});

describe("a run names its process to the pod, and its end", () => {
  it("the run's config says busy for its process; the worker's calls after it exit say ended for that process", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("served2", pod.mcp);
    await w.tick();
    await w.waitForChildren();

    const headers = fakeRuns()[0].mcp.mcpServers["synap-worker"].headers;
    expect(headers["X-Synap-Runner-State"]).toBe("busy");
    expect(headers["X-Synap-Process"]).toMatch(POD_PROCESS_RE);
    expect(headers["X-Synap-Process"]).toBe(w.state.runs[A].process);

    const after = pod.calls.filter((c) => c.headers["X-Synap-Runner-State"]);
    expect(after.length).toBeGreaterThan(0);
    for (const c of after) {
      expect(c.headers).toMatchObject({
        "X-Synap-Runner-State": "ended",
        "X-Synap-Process": headers["X-Synap-Process"],
        "X-Synap-Conversation": `claude-code:${CLAUDE_SID}`,
      });
    }
  });
});

describe("the verdict goes on the session itself", () => {
  it("blocked: one room line, nothing claimed, never run capture, never a close; the local record keeps it", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [{ key: "draft", kind: "document", owner: "agent", met: false }]);
    const w = mk("verdict1", pod.mcp);
    await w.tick();
    await w.waitForChildren();

    const posts = pod.calls.filter((c) => c.tool === "synap_post_message");
    expect(posts).toHaveLength(1);
    expect(posts[0].args).toEqual({
      channelId: `room-${A.slice(0, 8)}`,
      kind: "update",
      content: "Result: blocked — waiting on the person",
      idempotencyKey: `result:${A}:${w.state.runs[A].process}`,
    });
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);
    expect(pod.calls.some((c) => /capture|complete_session/.test(c.tool))).toBe(false);
    expect(w.state.runs[A].result).toBe("blocked — waiting on the person");
  });

  it("done: the ONE open deliverable the agent owns is claimed, then the room line", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "done — the cut is filed");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [
      { key: "video", kind: "file", owner: "agent", met: false },
      { key: "pr-x", kind: "pull_request", owner: "agent", met: true },
      { key: "ask-music", kind: "decision", owner: "human", met: false },
      { key: "looks-right", kind: "fact", owner: "agent", met: false },
      { key: "old", kind: "file", owner: "agent", met: false, retired: true },
    ]);
    const w = mk("verdict2", pod.mcp);
    await w.tick();
    await w.waitForChildren();

    const writes = pod.calls.filter((c) => c.tool === "synap_update_session" || c.tool === "synap_post_message");
    expect(writes.map((c) => [c.tool, c.args])).toEqual([
      ["synap_update_session", { sessionId: A, completeOutput: "video" }],
      [
        "synap_post_message",
        {
          channelId: `room-${A.slice(0, 8)}`,
          kind: "update",
          content: "Result: done — the cut is filed",
          idempotencyKey: `result:${A}:${w.state.runs[A].process}`,
        },
      ],
    ]);
  });

  it("done with two open deliverables: neither is guessed", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "done — both made");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [
      { key: "a", kind: "file", owner: "agent", met: false },
      { key: "b", kind: "file", owner: "agent", met: false },
    ]);
    const w = mk("verdict3", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);
    expect(pod.calls.filter((c) => c.tool === "synap_post_message")).toHaveLength(1);
  });

  it("done with an open pull request: the PR is never claimed (it is delivered when it merges)", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "done — PR #12 is open");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [
      { key: "pr-backend-12", kind: "pull_request", owner: "agent", met: false, ref: { url: "https://github.com/o/backend/pull/12" } },
    ]);
    const w = mk("verdict4", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);
    expect(pod.calls.filter((c) => c.tool === "synap_post_message").map((c) => c.args.content)).toEqual(["Result: done — PR #12 is open"]);
  });

  it("done, but the process exited non-zero: failed is posted and nothing is claimed", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "done — the cut is filed");
    vi.stubEnv("SYNAP_FAKE_EXIT", "3");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [{ key: "video", kind: "file", owner: "agent", met: false }]);
    const w = mk("verdict5", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(w.state.runs[A].status).toBe("failed");
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);
    expect(pod.calls.filter((c) => c.tool === "synap_post_message").map((c) => c.args.content)).toEqual([
      "Result: failed — the run exited 3; it said done — the cut is filed",
    ]);
  });

  it("done, but the outcomes could not be read: nothing is claimed, and that is said", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "done — the cut is filed");
    const lines: string[] = [];
    // The launch reads the session (read 1); the run's end reads it again (read 2), unreadable.
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [{ key: "video", kind: "file", owner: "agent", met: false }], 2);
    const w = mk("verdict6", pod.mcp, lines);
    await w.tick();
    await w.waitForChildren();
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);
    expect(lines.some((l) => l.includes(A) && l.includes("its outcomes could not be read (outcomes unavailable)"))).toBe(true);
    expect(pod.calls.filter((c) => c.tool === "synap_post_message")).toHaveLength(1);
  });
});

describe("a session handed back to resume never launches fresh", () => {
  it("an empty state file: nothing launches, one line per session, said once", async () => {
    const lines: string[] = [];
    const pod = stubPod({
      items: [A, B, C].map((id) => ({ id, goal: "g", resume: true, quietSince: "2026-10-29T10:00:00.000Z" })),
    });
    const w = mk("resume1", pod.mcp, lines);
    expect((await w.tick()).launched).toBe(0);
    expect((await w.tick()).launched).toBe(0);
    await w.waitForChildren();

    expect(fakeRuns()).toHaveLength(0);
    expect(Object.keys(w.state.runs)).toHaveLength(0);
    const said = lines.filter((l) => l.includes("no conversation of it"));
    expect(said).toHaveLength(3);
    for (const id of [A, B, C]) expect(said.some((l) => l.includes(id))).toBe(true);
  });

  it("with its conversation on this computer: resumed ONCE per quiet period, never a new conversation", async () => {
    const handed = { items: [{ id: A, goal: "g" }] as Array<Record<string, unknown>> };
    const pod = stubPod(handed);
    const w = mk("resume2", pod.mcp);
    await w.tick(); // the first launch
    await w.waitForChildren();
    expect(w.state.runs[A].claudeSessionId).toBe(CLAUDE_SID);

    // It went quiet; the pod hands it back to resume.
    handed.items = [{ id: A, goal: "g", resume: true, quietSince: "2026-10-29T10:00:00.000Z" }];
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();
    expect((await w.tick()).launched).toBe(0); // the same quiet period: once
    await w.waitForChildren();

    // Quiet again later: one more resume.
    handed.items = [{ id: A, goal: "g", resume: true, quietSince: "2026-10-30T10:00:00.000Z" }];
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();

    const runs = fakeRuns();
    expect(runs).toHaveLength(3);
    for (const r of runs.slice(1)) {
      expect(r.argv.slice(r.argv.indexOf("--resume"), r.argv.indexOf("--resume") + 2)).toEqual(["--resume", CLAUDE_SID]);
      expect(r.argv).not.toContain("--session-id");
      expect(r.argv[1]).toContain("went quiet");
    }
    expect(runs[1].argv[1]).toContain("2026-10-29T10:00:00.000Z");
    expect(w.state.runs[A].resumes).toBe(2);
  });

  it("a run that never started (no conversation) is not retried fresh once it is a resume item", async () => {
    const lines: string[] = [];
    const pod = stubPod({ items: [{ id: A, goal: "g", resume: true }] });
    const w = mk("resume3", pod.mcp, lines);
    // A launch that failed before Claude started, long enough ago to be due a retry.
    w.state.runs[A] = { sessionId: A, status: "failed", startedAt: "2026-10-01T00:00:00.000Z", finishedAt: "2026-10-01T00:00:00.000Z" };
    expect((await w.tick()).launched).toBe(0);
    expect(fakeRuns()).toHaveLength(0);
    expect(lines.some((l) => l.includes(A) && l.includes("not launched"))).toBe(true);
  });

  it("quiet since the run's own Result post: never resumed again (the post is the run's own activity)", async () => {
    const handed = { items: [{ id: A, goal: "g" }] as Array<Record<string, unknown>> };
    const pod = stubPod(handed);
    const w = mk("resume4", pod.mcp);
    await w.tick(); // the first launch; its end posts "Result: blocked — …"
    await w.waitForChildren();
    expect(pod.postedAt).toHaveLength(1);

    // The pod's quietSince is the session's newest activity: that Result post.
    handed.items = [{ id: A, goal: "g", resume: true, quietSince: pod.postedAt[0] }];
    expect((await w.tick()).launched).toBe(0);
    await w.waitForChildren();
    expect((await w.tick()).launched).toBe(0);
    await w.waitForChildren();
    expect(fakeRuns()).toHaveLength(1);
    expect(w.state.runs[A].resumes ?? 0).toBe(0);
  });

  it("a resume whose launch did not start leaves the quiet period due: the next tick resumes it", async () => {
    let gets = 0;
    // The GitHub pass fails once, on the resume's launch only.
    const githubToken = {
      get: async () => {
        gets++;
        if (gets === 2) throw new Error("GitHub said 502");
        return "ghs_token";
      },
    };
    const handed = { items: [{ id: A, goal: "g" }] as Array<Record<string, unknown>> };
    const pod = stubPod(handed);
    let t = Date.now();
    const w = mk("resume5", pod.mcp, [], { githubPass: () => githubToken, now: () => t });
    try {
      await w.tick();
      await w.waitForChildren();
      handed.items = [{ id: A, goal: "g", resume: true, quietSince: "2026-10-29T10:00:00.000Z" }];
      expect((await w.tick()).launched).toBe(0); // the token failed: nothing started
      expect(w.state.runs[A].resumedQuietSince).toBeUndefined();
      t += 61_000; // past the pass's retry wait
      expect((await w.tick()).launched).toBe(1); // still due
      await w.waitForChildren();
      expect(w.state.runs[A].resumedQuietSince).toBe("2026-10-29T10:00:00.000Z");
      expect(fakeRuns()).toHaveLength(2);
    } finally {
      w.stop();
    }
  });
});

const posts = (calls: Call[]) => calls.filter((c) => c.tool === "synap_post_message");
const stateFile = (agent: string) => path.join(os.homedir(), ".synap", "worker", agent, "state.json");

describe("the Result post survives a blip or a crash (task 57f66aae)", () => {
  it("a post lost to a blip is retried on the next tick under the same key, then never again", async () => {
    const lines: string[] = [];
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [], Infinity, { n: 1, mode: "lost" });
    const w = mk("settle1", pod.mcp, lines);
    await w.tick();
    await w.waitForChildren();
    expect(posts(pod.calls)).toHaveLength(1);
    expect(pod.room.size).toBe(0);
    expect(w.state.runs[A].unsettled).toBeDefined();
    expect(w.state.runs[A].settledAt).toBeUndefined();
    expect(lines.some((l) => l.includes(A) && l.includes("retried next tick"))).toBe(true);

    await w.tick();
    await w.waitForChildren();
    const sent = posts(pod.calls);
    expect(sent).toHaveLength(2);
    expect(sent[1].args.idempotencyKey).toBe(`result:${A}:${w.state.runs[A].process}`);
    expect(sent[1].args.idempotencyKey).toBe(sent[0].args.idempotencyKey);
    expect([...pod.room.values()].map((m) => m.content)).toEqual(["Result: blocked — waiting on the person"]);
    expect(w.state.runs[A].unsettled).toBeUndefined();
    expect(w.state.runs[A].settledAt).toBeDefined();

    await w.tick();
    await w.waitForChildren();
    expect(posts(pod.calls)).toHaveLength(2);
    expect(fakeRuns()).toHaveLength(1); // its own Result line never woke it
  });

  it("a post that landed but whose answer was lost: the retry returns it, the room has ONE line", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [], Infinity, { n: 1, mode: "unacked" });
    const w = mk("settle2", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    await w.tick();
    await w.waitForChildren();
    expect(posts(pod.calls)).toHaveLength(2);
    expect(pod.room.size).toBe(1);
    expect(w.state.runs[A].unsettled).toBeUndefined();
  });

  it("the worker died before its post landed: the next worker on this computer posts it", async () => {
    const first = stubPod({ items: [{ id: A, goal: "g" }] }, [], Infinity, { n: 1, mode: "lost" });
    const w1 = mk("settle3", first.mcp);
    await w1.tick();
    await w1.waitForChildren();
    const process1 = w1.state.runs[A].process;
    expect(JSON.parse(fs.readFileSync(stateFile("settle3"), "utf8")).runs[A].unsettled).toBeDefined();

    const second = stubPod({ items: [] });
    const w2 = mk("settle3", second.mcp);
    await w2.tick();
    const sent = posts(second.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].args).toMatchObject({ content: "Result: blocked — waiting on the person", idempotencyKey: `result:${A}:${process1}` });
    expect(sent[0].headers).toMatchObject({ "X-Synap-Runner-State": "ended", "X-Synap-Process": process1 });
  });

  it(`gives up after ${MAX_SETTLE_ATTEMPTS} tries, and says so`, async () => {
    const lines: string[] = [];
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [], Infinity, { n: Infinity, mode: "lost" });
    const w = mk("settle4", pod.mcp, lines);
    await w.tick();
    await w.waitForChildren();
    for (let i = 1; i < MAX_SETTLE_ATTEMPTS + 2; i++) await w.tick();
    expect(posts(pod.calls)).toHaveLength(MAX_SETTLE_ATTEMPTS);
    expect(w.state.runs[A].unsettled).toBeUndefined();
    expect(lines.some((l) => l.includes(A) && l.includes(`gave up after ${MAX_SETTLE_ATTEMPTS} tries`))).toBe(true);
  });
});

describe("a run that dies says so in its room (task e337af57)", () => {
  it("exit non-zero with no WORKER-RESULT: one `Result: failed` line saying how it ended", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "none");
    vi.stubEnv("SYNAP_FAKE_EXIT", "2");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [{ key: "video", kind: "file", owner: "agent", met: false }]);
    const w = mk("dead1", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(w.state.runs[A]).toMatchObject({ status: "failed", result: "Did it." });
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual(["Result: failed — the run exited 2 without a verdict: Did it."]);
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);

    // Its own line is no follow-up: the next tick resumes nothing.
    expect((await w.tick()).launched).toBe(0);
    expect(fakeRuns()).toHaveLength(1);
  });

  it("exit 0 with no WORKER-RESULT: one `Result: blocked` line with what it printed, nothing claimed (as a program run)", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "none");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [{ key: "video", kind: "file", owner: "agent", met: false }]);
    const w = mk("dead5", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(w.state.runs[A]).toMatchObject({ status: "done", exitCode: 0, result: "Did it." });
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual([
      "Result: blocked — claude ended without a WORKER-RESULT line; it printed: Did it.",
    ]);
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);
    // The one sentence both paths post; a run that printed nothing says so.
    expect(noVerdictLine("hermes", "  a\n b ")).toBe("blocked — hermes ended without a WORKER-RESULT line; it printed: a b");
    expect(noVerdictLine("claude", undefined)).toBe("blocked — claude ended without a WORKER-RESULT line; it printed nothing");
  });

  it("a Claude run that never ends is stopped after --run-timeout and the waiting (--once) worker returns: failed, said in the room", async () => {
    vi.stubEnv("SYNAP_FAKE_HANG", "1");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = createWorker(
      { agent: "dead6", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work"), runTimeout: "300ms" },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    // What `synap worker --once` waits on before it exits: it returns once the run is stopped.
    await w.waitForChildren();
    expect(w.state.runs[A]).toMatchObject({
      status: "failed",
      exitCode: null,
      claudeSessionId: CLAUDE_SID,
      result: "stopped after 300ms (--run-timeout): claude did not finish",
    });
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual([
      // The stand-in has no SIGTERM handler, so the stop's signal ends it (real Claude Code exits 143).
      "Result: failed — the run was stopped by SIGTERM without a verdict: stopped after 300ms (--run-timeout): claude did not finish",
    ]);
    const log = fs.readFileSync(path.join(os.homedir(), ".synap", "worker", "dead6", "runs", `${A}.jsonl`), "utf8");
    expect(log).toContain("synap-worker: stopped after 300ms (--run-timeout)");
  }, 15_000);

  it("a verdict printed before the stop is kept: a `done` is heard as failed, with what it said", async () => {
    vi.stubEnv("SYNAP_FAKE_HANG", "said");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] }, [{ key: "cut", kind: "file", owner: "agent", met: false }]);
    const w = createWorker(
      { agent: "dead7", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work"), runTimeout: "300ms" },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    expect(w.state.runs[A]).toMatchObject({ status: "failed", result: "stopped after 300ms (--run-timeout): claude did not finish" });
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual(["Result: failed — the run did not end cleanly; it said done — the cut is filed"]);
    expect(pod.calls.some((c) => c.tool === "synap_update_session")).toBe(false);
  }, 15_000);

  it("a Claude run's own default is 180 min (a program run's stays 60); --run-timeout overrides it", () => {
    expect(DEFAULT_CLAUDE_RUN_TIMEOUT_MS).toBe(180 * 60_000);
    expect(DEFAULT_RUN_TIMEOUT_MS).toBe(60 * 60_000);
    const said: string[] = [];
    mk("dead8", stubPod({ items: [] }).mcp, said);
    expect(said.join("\n")).toContain("runs stopped after 180m");
    const set: string[] = [];
    createWorker(
      { agent: "dead9", claudeBin: fakeClaude, cwd: tmp, runTimeout: "2h" },
      { mcp: stubPod({ items: [] }).mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: (l) => set.push(l) }
    );
    expect(set.join("\n")).toContain("runs stopped after 2h");
  });

  it("the worker restarted while a run was in flight: the pod hears that runner end, and the room why", async () => {
    const proc = "box:4242:1793600000000";
    fs.mkdirSync(path.dirname(stateFile("dead2")), { recursive: true });
    const running: RunRecord = {
      sessionId: A,
      status: "running",
      startedAt: "2026-11-01T10:00:00.000Z",
      launchedAt: "2026-11-01T10:00:00.000Z",
      mode: "print",
      pid: 999_999,
      claudeSessionId: CLAUDE_SID,
      process: proc,
    };
    fs.writeFileSync(stateFile("dead2"), JSON.stringify({ runs: { [A]: running } }));
    const pod = stubPod({ items: [] });
    const w = mk("dead2", pod.mcp);
    await w.tick();
    const read = pod.calls.find((c) => c.tool === "synap_get_session");
    expect(read?.headers).toMatchObject({ "X-Synap-Runner-State": "ended", "X-Synap-Process": proc, "X-Synap-Conversation": `claude-code:${CLAUDE_SID}` });
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual([
      "Result: failed — the run ended without a verdict: worker restarted while this run was in flight",
    ]);
    expect(posts(pod.calls)[0].args.idempotencyKey).toBe(`result:${A}:${proc}`);
  });

  it.skipIf(process.platform === "win32")(
    "a previous worker's print run still running (52374925): stopped (SIGTERM, then SIGKILL after the grace), named live while its group runs, reported ended only once it is gone",
    async () => {
      const proc = "box:4243:1793600000000";
      // A run that outlived its SIGKILLed worker: its own process group, and it ignores SIGTERM.
      const spawnedAt = Date.now();
      const orphan = spawn(process.execPath, ["-e", `process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);`], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const exited = new Promise((r) => orphan.once("exit", r));
      try {
        await new Promise((r) => orphan.stdout!.once("data", r));
        let clock = Date.now();
        fs.mkdirSync(path.dirname(stateFile("dead2b")), { recursive: true });
        // Its worker is gone (a pid that has exited).
        const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        await new Promise((r) => gone.once("exit", r));
        const running: RunRecord = {
          sessionId: A,
          status: "running",
          startedAt: new Date(spawnedAt).toISOString(),
          launchedAt: new Date(spawnedAt).toISOString(),
          worker: { pid: gone.pid!, startedAt: spawnedAt },
          mode: "print",
          pid: orphan.pid,
          claudeSessionId: CLAUDE_SID,
          process: proc,
        };
        fs.writeFileSync(stateFile("dead2b"), JSON.stringify({ runs: { [A]: running } }));
        const pod = stubPod({ items: [{ id: A, goal: "g" }] });
        const said: string[] = [];
        const w = mk("dead2b", pod.mcp, said, { now: () => clock });

        expect(said.join("\n")).toContain(`a previous worker's run is still running (pid ${orphan.pid})`);
        expect(w.state.runs[A].status).toBe("running");
        expect(w.backgroundRunning()).toBe(1);
        await w.tick();
        // Alive (SIGTERM ignored): still running, named on the poll, nothing said ended, nothing relaunched.
        expect(w.state.runs[A].status).toBe("running");
        expect(pod.calls.find((c) => c.tool === "synap_orient")?.headers["X-Synap-Running"]).toBe(proc);
        expect(posts(pod.calls)).toEqual([]);
        expect(pod.calls.some((c) => c.headers["X-Synap-Runner-State"] === "ended")).toBe(false);
        expect(fakeRuns()).toEqual([]);

        clock += RUN_KILL_GRACE_MS;
        await w.tick();
        await exited;
        await w.tick();
        expect(w.state.runs[A].status).toBe("failed");
        expect(w.backgroundRunning()).toBe(0);
        expect(posts(pod.calls).map((c) => c.args.content)).toEqual([
          "Result: failed — the run ended without a verdict: worker restarted while this run was in flight; its process group was stopped",
        ]);
        expect(pod.calls.find((c) => c.headers["X-Synap-Runner-State"] === "ended")?.headers["X-Synap-Process"]).toBe(proc);
      } finally {
        orphan.kill("SIGKILL");
      }
    },
    20_000
  );

  it.skipIf(process.platform === "win32")(
    "a second worker of the agent (a --once the waker started) leaves a LIVE worker's run alone: never signalled, never reported ended",
    async () => {
      const spawnedAt = Date.now();
      const peer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      const run = spawn(process.execPath, ["-e", `console.log("ready"); setInterval(() => {}, 1000);`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
      try {
        await new Promise((r) => run.stdout!.once("data", r));
        fs.mkdirSync(path.dirname(stateFile("peer1")), { recursive: true });
        const running: RunRecord = {
          sessionId: A,
          status: "running",
          startedAt: new Date(spawnedAt).toISOString(),
          launchedAt: new Date(spawnedAt).toISOString(),
          mode: "print",
          pid: run.pid,
          claudeSessionId: CLAUDE_SID,
          process: "box:4244:1793600000000",
          worker: { pid: peer.pid!, startedAt: processStartedAt(peer.pid!) ?? spawnedAt },
        };
        fs.writeFileSync(stateFile("peer1"), JSON.stringify({ runs: { [A]: running } }));
        const pod = stubPod({ items: [{ id: A, goal: "g" }] });
        const said: string[] = [];
        const w = createWorker(
          { agent: "peer1", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work"), maxParallel: "3", once: true },
          { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: (l) => said.push(l) }
        );
        expect(said.join("\n")).toContain(`its run belongs to another worker of peer1 still running (pid ${peer.pid})`);
        await w.tick();
        expect(w.state.runs[A].status).toBe("running");
        expect(w.backgroundRunning()).toBe(0);
        expect(posts(pod.calls)).toEqual([]);
        expect(pod.calls.some((c) => c.headers["X-Synap-Runner-State"] === "ended")).toBe(false);
        expect(fakeRuns()).toEqual([]);
        // The run was never signalled.
        expect(run.exitCode).toBeNull();
        expect(run.signalCode).toBeNull();
      } finally {
        run.kill("SIGKILL");
        peer.kill("SIGKILL");
      }
    },
    20_000
  );

  it.skipIf(process.platform === "win32")(
    "a previous worker's run whose leader ended (Claude on its broken pipe) while a tool it started runs on in its group: the group is stopped, then reported",
    async () => {
      // The leader starts a child in ITS group (not detached), prints the child's pid, and exits.
      const spawnedAt = Date.now();
      const leader = spawn(
        process.execPath,
        ["-e", `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); c.unref(); console.log(c.pid);`],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] }
      );
      const childPid = Number(await new Promise<string>((r) => leader.stdout!.once("data", (b: Buffer) => r(b.toString().trim()))));
      await new Promise((r) => leader.once("exit", r));
      try {
        expect(processAlive(childPid)).toBe(true);
        fs.mkdirSync(path.dirname(stateFile("dead2c")), { recursive: true });
        const running: RunRecord = {
          sessionId: A,
          status: "running",
          startedAt: new Date(spawnedAt).toISOString(),
          launchedAt: new Date(spawnedAt).toISOString(),
          mode: "print",
          pid: leader.pid,
          claudeSessionId: CLAUDE_SID,
          process: "box:4246:1793600000000",
        };
        fs.writeFileSync(stateFile("dead2c"), JSON.stringify({ runs: { [A]: running } }));
        const pod = stubPod({ items: [] });
        const said: string[] = [];
        const w = mk("dead2c", pod.mcp, said);
        expect(said.join("\n")).toContain(`a previous worker's run is still running (pid ${leader.pid})`);
        expect(w.state.runs[A].status).toBe("running");
        // SIGTERM reached the group: the child ends.
        for (let i = 0; i < 50 && processAlive(childPid); i++) await new Promise((r) => setTimeout(r, 100));
        expect(processAlive(childPid)).toBe(false);
        await w.tick();
        expect(w.state.runs[A].status).toBe("failed");
        expect(posts(pod.calls).map((c) => c.args.content)).toEqual([
          "Result: failed — the run ended without a verdict: worker restarted while this run was in flight; its process group was stopped",
        ]);
      } finally {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    },
    20_000
  );

  it.skipIf(process.platform === "win32")("ONE worker of an agent on this computer: a --once worker exits while another lives; a service waits, then takes it", async () => {
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const file = workerPidFile("lock1");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ pid: holder.pid, startedAt: processStartedAt(holder.pid!) ?? Date.now() }));
      const said: string[] = [];
      expect(await holdAgentWorker("lock1", { once: true, intervalMs: 10, say: (l) => said.push(l) })).toBeUndefined();
      expect(said).toEqual([`another worker of lock1 runs on this computer (pid ${holder.pid}): it takes lock1's work; this --once worker exits`]);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).pid).toBe(holder.pid);

      const waits: string[] = [];
      const release = await holdAgentWorker("lock1", {
        once: false,
        intervalMs: 10,
        say: (l) => waits.push(l),
        sleep: async () => {
          holder.kill("SIGKILL");
          await new Promise((r) => holder.once("exit", r));
        },
      });
      expect(release).toBeTypeOf("function");
      expect(waits).toEqual([`another worker of lock1 runs on this computer (pid ${holder.pid}): waiting for it to end, then this worker takes lock1's work`]);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).pid).toBe(process.pid);
      release!();
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it.skipIf(process.platform === "win32")("a recorded pid now held by another program (it started at another time) is never signalled: the run is reported ended", async () => {
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
      fs.mkdirSync(path.dirname(stateFile("reuse1")), { recursive: true });
      const running: RunRecord = { sessionId: A, status: "running", startedAt: hourAgo, launchedAt: hourAgo, mode: "print", pid: other.pid, process: "box:4245:1793600000000" };
      fs.writeFileSync(stateFile("reuse1"), JSON.stringify({ runs: { [A]: running } }));
      const pod = stubPod({ items: [] });
      const w = mk("reuse1", pod.mcp);
      expect(w.state.runs[A].status).toBe("failed");
      expect(w.backgroundRunning()).toBe(0);
      await new Promise((r) => setTimeout(r, 200));
      expect(other.exitCode).toBeNull();
      expect(other.signalCode).toBeNull();
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("a run cut off by usage limits too many times: failed, and said in the room", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("dead3", pod.mcp);
    w.state.runs[A] = {
      sessionId: A,
      status: "limited",
      startedAt: "2026-11-01T10:00:00.000Z",
      finishedAt: "2026-11-01T11:00:00.000Z",
      limitResumes: MAX_LIMIT_RESUMES,
      claudeSessionId: CLAUDE_SID,
      process: "box:1:1793600000000",
    };
    expect((await w.tick()).launched).toBe(0);
    expect(w.state.runs[A].status).toBe("failed");
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual([
      `Result: failed — the run ended without a verdict: stopped: cut off by a usage limit ${MAX_LIMIT_RESUMES + 1} times`,
    ]);
    expect(fakeRuns()).toHaveLength(0);
  });

  it("a background run that vanished: failed, and said in the room", async () => {
    const exec: ExecFn = async (_bin, args) => ({ code: 0, stdout: args[0] === "agents" ? "[]" : "", stderr: "" });
    const pod = stubPod({ items: [] });
    const w = mk("dead4", pod.mcp, [], { exec });
    w.state.runs[A] = {
      sessionId: A,
      status: "running",
      mode: "bg",
      bgId: "bg1",
      startedAt: "2026-11-01T10:00:00.000Z",
      launchedAt: "2026-11-01T10:00:00.000Z",
      claudeSessionId: CLAUDE_SID,
      process: "box:1:1793600000000",
    };
    await w.tick();
    expect(w.state.runs[A].status).toBe("failed");
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual([
      "Result: failed — the run ended without a verdict: background session no longer listed by claude agents",
    ]);
  });

  it("the synthesised sentence is one line of at most 300 characters", () => {
    expect(deadRunSentence({ result: "a\n\n  b", exitCode: 1 })).toBe("the run exited 1 without a verdict: a b");
    expect(deadRunSentence({})).toBe("the run ended without a verdict");
    const long = deadRunSentence({ result: "x".repeat(500) });
    expect(long).toHaveLength(300);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("the run's runner row, as the pod keeps it (wave contract W2 items 1-4)", () => {
  const endCalls = (calls: Call[]) => calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended");

  it("the run's config names the session it works (X-Synap-Session) beside its process and state", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("runrow1", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(fakeRuns()[0].mcp.mcpServers["synap-worker"].headers).toMatchObject({
      "X-Synap-Session": A,
      "X-Synap-Process": w.state.runs[A].process,
      "X-Synap-Runner-State": "busy",
    });
  });

  it("the poll names each run still alive (X-Synap-Running), and none once it ended", async () => {
    vi.stubEnv("SYNAP_FAKE_HANG", "1");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = createWorker(
      { agent: "runrow2", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work"), runTimeout: "1500ms" },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick(); // launches the run
    await w.tick(); // the run is alive: this poll names it
    await w.waitForChildren(); // stopped by its timeout
    await w.tick();
    const orient = pod.calls.filter((c) => c.tool === "synap_orient").map((c) => c.headers["X-Synap-Running"]);
    expect(orient).toEqual([undefined, w.state.runs[A].process, undefined]);
  }, 15_000);

  it("a --once worker says so on its poll (X-Synap-Runner-Mode: once); a long-running one does not", async () => {
    const once = stubPod({ items: [] });
    await createWorker(
      { agent: "runrow3", claudeBin: fakeClaude, cwd: tmp, once: true },
      { mcp: once.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    ).tick();
    expect(once.calls[0].headers).toMatchObject({ "X-Synap-Runner": `synap-worker/${VERSION}`, "X-Synap-Runner-Mode": "once" });
    const serving = stubPod({ items: [] });
    await mk("runrow4", serving.mcp).tick();
    expect(serving.calls[0].headers["X-Synap-Runner-Mode"]).toBeUndefined();
  });

  it("the end carries the exit code and the verdict the room hears", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("runrow5", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    const ends = endCalls(pod.calls);
    expect(ends.length).toBeGreaterThan(0);
    for (const c of ends) expect(c.headers).toMatchObject({ "X-Synap-Run-Exit": "0", "X-Synap-Run-Verdict": "blocked" });
  });

  it("done that exited non-zero ends as failed, exit 3", async () => {
    vi.stubEnv("SYNAP_FAKE_VERDICT", "done — the cut is filed");
    vi.stubEnv("SYNAP_FAKE_EXIT", "3");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("runrow6", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    for (const c of endCalls(pod.calls)) expect(c.headers).toMatchObject({ "X-Synap-Run-Exit": "3", "X-Synap-Run-Verdict": "failed" });
  });

  it("a run a signal stopped sends the signal's name as its exit, and the room hears it", async () => {
    vi.stubEnv("SYNAP_FAKE_SIGNAL", "SIGKILL");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("runrow7", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(w.state.runs[A]).toMatchObject({ status: "failed", exitCode: null, exitSignal: "SIGKILL" });
    const ends = endCalls(pod.calls);
    expect(ends.length).toBeGreaterThan(0);
    for (const c of ends) expect(c.headers).toMatchObject({ "X-Synap-Run-Exit": "SIGKILL", "X-Synap-Run-Verdict": "failed" });
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual(["Result: failed — the run was stopped by SIGKILL without a verdict"]);
  });
});

describe("a failed Claude run says why, in plain words (wave W2 item 2)", () => {
  const run = async (agent: string, events: Array<Record<string, unknown>>, exit: number) => {
    vi.stubEnv("SYNAP_FAKE_EVENTS", JSON.stringify(events));
    vi.stubEnv("SYNAP_FAKE_EXIT", String(exit));
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk(agent, pod.mcp);
    await w.tick();
    await w.waitForChildren();
    return { w, lines: posts(pod.calls).map((c) => c.args.content) };
  };

  it("not logged in (the failure printed as the result): needs a login on this computer", async () => {
    const { w, lines } = await run(
      "why1",
      [{ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }],
      1
    );
    expect(w.state.runs[A].status).toBe("failed");
    expect(lines).toEqual([
      "Result: failed — the run exited 1 without a verdict: needs a login on this computer: run `claude` once and sign in · it printed: Not logged in · Please run /login",
    ]);
  });

  it("an API error the retries never got past (system/api_retry): named", async () => {
    const { lines } = await run(
      "why2",
      [
        { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: "overloaded" },
        { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: overloaded" },
      ],
      1
    );
    expect(lines).toEqual(["Result: failed — the run exited 1 without a verdict: the Claude API was overloaded · it printed: API Error: overloaded"]);
  });

  it("its MCP server did not start: the run ended without a verdict, and the room hears which server", async () => {
    const { lines } = await run(
      "why3",
      [
        { type: "system", subtype: "init", session_id: CLAUDE_SID, mcp_servers: [{ name: "synap-worker", status: "failed" }] },
        { type: "result", subtype: "success", is_error: false, result: "I could not reach the session." },
      ],
      0
    );
    expect(lines).toEqual([
      "Result: blocked — claude ended without a WORKER-RESULT line (an MCP server failed to start: synap-worker); it printed: I could not reach the session.",
    ]);
  });

  it("a usage limit keeps its own words: no reason is added over it", async () => {
    const { lines } = await run(
      "why4",
      [
        { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 429, error: "rate_limit" },
        { type: "assistant", parent_tool_use_id: null, error: "rate_limit", api_error_status: 429, message: { content: [{ type: "text", text: "You've hit your session limit" }] } },
        { type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your session limit" },
      ],
      1
    );
    expect(lines).toEqual(["Result: failed — the run exited 1 without a verdict: You've hit your session limit"]);
  });

  it("a run that printed its verdict is not explained over: what it said stands", async () => {
    const { lines } = await run(
      "why5",
      [
        { type: "system", subtype: "init", session_id: CLAUDE_SID, mcp_server_errors: [{ name: "other", type: "invalid_config", message: "x" }] },
        { type: "result", subtype: "success", is_error: false, result: "WORKER-RESULT: blocked — waiting on the person" },
      ],
      0
    );
    expect(lines).toEqual(["Result: blocked — waiting on the person"]);
  });
});

describe("a --once worker keeps its runs live while it waits for them (review of #144)", () => {
  it("it beats on a timer, naming the run alive, as a once poll; it stops beating once the run ended", async () => {
    vi.stubEnv("SYNAP_FAKE_HANG", "1");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = createWorker(
      { agent: "beat1", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work"), runTimeout: "1500ms", once: true },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick(); // its one poll: launches the run
    const polls = () => pod.calls.filter((c) => c.tool === "synap_orient");
    expect(polls()).toHaveLength(1);
    // What `synap worker --once` does after its tick (a heartbeat every 200 ms here, every minute for real).
    await waitForRuns(w, { intervalMs: 30_000, heartbeatMs: 200, stopped: () => false });
    const beats = polls().slice(1);
    expect(beats.length).toBeGreaterThanOrEqual(3);
    for (const b of beats) {
      expect(b.headers).toMatchObject({
        "X-Synap-Running": w.state.runs[A].process,
        "X-Synap-Runner": `synap-worker/${VERSION}`,
        "X-Synap-Runner-Mode": "once",
      });
    }
    // The run ended: no beat is left running after the wait.
    const after = polls().length;
    await new Promise((r) => setTimeout(r, 600));
    expect(polls()).toHaveLength(after);
    expect(RUN_HEARTBEAT_MS).toBeLessThanOrEqual(60_000);
  }, 15_000);

  it("its run's config and its end report say `once` too, and the end report names the session", async () => {
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = createWorker(
      { agent: "beat2", claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work"), once: true },
      { mcp: pod.mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    expect(fakeRuns()[0].mcp.mcpServers["synap-worker"].headers).toMatchObject({ "X-Synap-Runner-Mode": "once", "X-Synap-Session": A });
    const ends = pod.calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended");
    expect(ends.length).toBeGreaterThan(0);
    for (const c of ends) {
      expect(c.headers).toMatchObject({ "X-Synap-Session": A, "X-Synap-Runner": `synap-worker/${VERSION}`, "X-Synap-Runner-Mode": "once" });
    }
  });
});

describe("a run that dies before Claude Code says anything is still reported (review of #144)", () => {
  it("exit 1 before its init: one end report with session, process, exit and verdict failed, no conversation", async () => {
    vi.stubEnv("SYNAP_FAKE_SILENT_EXIT", "1");
    const pod = stubPod({ items: [{ id: A, goal: "g" }] });
    const w = mk("silent1", pod.mcp);
    await w.tick();
    await w.waitForChildren();
    expect(w.state.runs[A]).toMatchObject({ status: "failed", exitCode: 1 });
    expect(w.state.runs[A].claudeSessionId).toBeUndefined();
    const ends = pod.calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended");
    expect(ends.length).toBeGreaterThan(0);
    // One report: every call of the settle carries the same end headers.
    expect(new Set(ends.map((c) => JSON.stringify(c.headers))).size).toBe(1);
    expect(ends[0].headers).toMatchObject({
      "X-Synap-Session": A,
      "X-Synap-Process": w.state.runs[A].process,
      "X-Synap-Runner": `synap-worker/${VERSION}`,
      "X-Synap-Run-Exit": "1",
      "X-Synap-Run-Verdict": "failed",
    });
    expect(ends[0].headers).not.toHaveProperty("X-Synap-Conversation");
    expect(posts(pod.calls).map((c) => c.args.content)).toEqual(["Result: failed — the run exited 1 without a verdict"]);
  });
});
