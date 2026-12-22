/**
 * Every run's end reaches the pod with its verdict AND its reason, whatever the
 * engine (finding cfc61337: a Codex run that printed `WORKER-RESULT: blocked |
 * <why>` was heard as no verdict, so the pod's runner row kept verdict NULL and
 * the room got no Result line; its headers also named Claude Code and Anthropic).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import { encodeRunReason, RUN_REASON_MAX } from "../lib/conversation-headers.js";
import { createWorker } from "./worker.js";
import type { WorkerEngine } from "./worker-engine.js";
import {
  cutLine,
  deadRunSentence,
  noVerdictLine,
  outputTail,
  pendingSettle,
  programConversation,
  RUN_MCP_SERVER,
  runEndHeaders,
  runMcpConfig,
  unreadVerdictSentence,
} from "./worker-run-report.js";
import type { RunRecord } from "./worker-state.js";

const S = "cccccccc-0000-4000-8000-000000000003";
const WHY = "un environnement inscriptible est nécessaire pour créer et valider le pack Musique.";

describe("a run's reason on the wire", () => {
  it("is one line, percent-encoded UTF-8, decoded back exactly; empty sends nothing", () => {
    const enc = encodeRunReason(`  ${WHY}\n second\tline `)!;
    expect(enc).toMatch(/^[\x21-\x7E]+$/);
    expect(decodeURIComponent(enc)).toBe(`${WHY} second line`);
    expect(encodeRunReason("   ")).toBeUndefined();
    expect(encodeRunReason(undefined)).toBeUndefined();
  });
  it("is cut to RUN_REASON_MAX characters, and by whole characters until the encoded value fits 2048", () => {
    expect(decodeURIComponent(encodeRunReason("a".repeat(500))!)).toBe("a".repeat(RUN_REASON_MAX));
    const wide = encodeRunReason("é".repeat(300) + "😀".repeat(100))!;
    expect(wide.length).toBeLessThanOrEqual(2048);
    expect(() => decodeURIComponent(wide)).not.toThrow();
  });
  it("rides with the verdict on the end report, never without one", () => {
    const end = { process: "devbox:1:1792000000000", exit: "0" };
    const h = runEndHeaders({ ...end, verdict: { status: "blocked", sentence: WHY } })!;
    expect(h["X-Synap-Run-Verdict"]).toBe("blocked");
    expect(decodeURIComponent(h["X-Synap-Run-Reason"]!)).toBe(WHY);
    expect(runEndHeaders(end)).not.toHaveProperty("X-Synap-Run-Reason");
    expect(runEndHeaders({ ...end, verdict: { status: "failed", sentence: "" } })).not.toHaveProperty("X-Synap-Run-Reason");
  });
});

/** A lone surrogate: half of an emoji, which no header (and no well-formed string) can carry. */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const EMOJI = "😀";

describe("a cut never splits an emoji (review of #175: a lone surrogate wedged the worker)", () => {
  it("each sentence builder cuts by whole characters, where a UTF-16 cut fell inside the emoji", () => {
    // Each input puts the emoji exactly across the builder's old UTF-16 cut.
    const unread = unreadVerdictSentence(`${"x".repeat(264)}${EMOJI}tail`);
    const dead = deadRunSentence({ exitCode: 1, result: `${"x".repeat(262)}${EMOJI}tail` });
    const none = noVerdictLine("codex", `${EMOJI}${"x".repeat(199)}`);
    const tail = outputTail(`${EMOJI}${"x".repeat(199)}`, 200);
    for (const line of [unread, dead, none, tail, cutLine(`${"x".repeat(298)}${EMOJI}`, 299)]) {
      expect(line).not.toMatch(LONE);
      expect(() => encodeURIComponent(line)).not.toThrow();
    }
    expect(Array.from(unread)).toHaveLength(300);
    expect(Array.from(dead)).toHaveLength(300);
  });
  it("the end report carries a reason with a lone surrogate in it, as U+FFFD, and never throws", () => {
    const h = runEndHeaders({ process: "mac:1:1", exit: "1", verdict: { status: "failed", sentence: `${"x".repeat(298)}\uD83D` } })!;
    expect(decodeURIComponent(h["X-Synap-Run-Reason"]!)).toBe(`${"x".repeat(298)}\uFFFD`);
    const owed = pendingSettle(
      { sessionId: S, startedAt: "2026-12-16T14:40:13.800Z", status: "failed", exitCode: 1, process: "mac:1:1", result: `${"x".repeat(298)}${EMOJI}` } as RunRecord,
      undefined,
      false
    )!;
    expect(owed.verdict?.sentence).not.toMatch(LONE);
    expect(() => runEndHeaders(owed)).not.toThrow();
  });
});

describe("an end owed across a restart names what its launch named (review of #175)", () => {
  const sid = "8c34a72b-b1c1-4c37-9c1f-02920b69ccb2";
  it("the owed end keeps the launch's program, saved and read back, whatever engine settles it", () => {
    const rec = {
      sessionId: S,
      startedAt: "2026-12-16T14:40:13.800Z",
      status: "done",
      exitCode: 0,
      process: "mac:1:1",
      claudeSessionId: sid,
      program: "codex",
    } as RunRecord;
    const owed = JSON.parse(JSON.stringify(pendingSettle(rec, `blocked | ${WHY}`, true))) as NonNullable<ReturnType<typeof pendingSettle>>;
    expect(owed.program).toBe("codex");
    const h = runEndHeaders({ ...owed, sessionId: S })!;
    expect(h["X-Synap-Conversation"]).toBe(`codex:${sid}`);
    expect(h).not.toHaveProperty("X-Synap-Model-Provider");
    // A Claude launch's owed end still names Claude Code.
    const claude = pendingSettle({ ...rec, program: undefined }, "done — ok", true)!;
    expect(claude).not.toHaveProperty("program");
    expect(runEndHeaders({ ...claude, sessionId: S })!["X-Synap-Conversation"]).toBe(`claude-code:${sid}`);
  });
});

describe("a run's end owes a verdict for every result line", () => {
  const rec = (over: Partial<RunRecord> = {}): RunRecord =>
    ({ sessionId: S, startedAt: "2026-12-16T14:40:13.800Z", status: "done", exitCode: 0, process: "mac:1:1", ...over }) as RunRecord;
  it("Codex's `blocked | <why>` is blocked with its why", () => {
    expect(pendingSettle(rec(), `blocked | ${WHY}`, true)?.verdict).toEqual({ status: "blocked", sentence: WHY });
  });
  it("a result line that names no verdict is blocked for a person to judge, never nothing", () => {
    const v = pendingSettle(rec(), "done | blocked | failed — <one sentence>", true)?.verdict;
    expect(v?.status).toBe("blocked");
    expect(v?.sentence).toContain("named no verdict: done | blocked | failed");
    expect(pendingSettle(rec(), "all good", true)?.verdict?.status).toBe("blocked");
  });
  it("no result line and a clean exit: the runner only hears it ended", () => {
    expect(pendingSettle(rec(), undefined, true)?.verdict).toBeUndefined();
  });
});

describe("a program engine's run names its own harness and no provider", () => {
  const sid = "8c34a72b-b1c1-4c37-9c1f-02920b69ccb2";
  it("its conversation is <template>:<id>, never claude-code; an unreadable slug is `program`", () => {
    expect(programConversation("codex", sid)).toBe(`codex:${sid}`);
    expect(programConversation("Hermes Agent", sid)).toBe(`program:${sid}`);
    expect(programConversation("claude-code", sid)).toBe(`program:${sid}`);
    expect(programConversation("codex", "not-a-uuid")).toBeUndefined();
  });
  it("its MCP config and its end report carry no Anthropic provider; a Claude run's still do", () => {
    const cfg = runMcpConfig("https://pod.example", "k", sid, "mac:1:1", undefined, { sessionId: S, program: "codex" }) as {
      mcpServers: Record<string, { headers: Record<string, string> }>;
    };
    const h = cfg.mcpServers[RUN_MCP_SERVER]!.headers;
    expect(h["X-Synap-Conversation"]).toBe(`codex:${sid}`);
    expect(h["X-Synap-Process"]).toBe("mac:1:1");
    expect(h).not.toHaveProperty("X-Synap-Model-Provider");
    expect(runEndHeaders({ process: "mac:1:1", program: "codex" })).not.toHaveProperty("X-Synap-Model-Provider");
    expect(runEndHeaders({ process: "mac:1:1" })).toMatchObject({ "X-Synap-Model-Provider": "anthropic" });
  });
});

describe("a Codex run that ends `WORKER-RESULT: blocked | <why>` (finding cfc61337, end to end)", () => {
  let home: string;
  let oldHome: string | undefined;
  let root: string;
  const workers: Array<{ stop(): void }> = [];
  beforeEach(() => {
    oldHome = process.env.HOME;
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wverdict-home-")));
    process.env.HOME = home;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wverdict-root-")));
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    for (const w of workers.splice(0)) w.stop();
  });

  it("the pod hears ended + blocked + its reason, the room gets the Result line, and nothing names Anthropic", async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown>; headers: Record<string, string> }> = [];
    const mcp: McpCallClient = {
      async call(tool, args, opts) {
        calls.push({ tool, args: (args ?? {}) as Record<string, unknown>, headers: (opts?.headers ?? {}) as Record<string, string> });
        if (tool === "synap_orient") {
          return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: 1, countIsLowerBound: false, items: [{ id: S, goal: "g" }] } } }) };
        }
        if (tool === "synap_get_session") {
          return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } }) };
        }
        if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: [] }) };
        return { isError: false, text: "{}" };
      },
    };
    const prog = path.join(root, "fake-codex.sh");
    fs.writeFileSync(prog, `#!/bin/sh\nprintf 'working...\\nWORKER-RESULT: blocked | ${WHY}\\n'\n`, { mode: 0o755 });
    const engine = {
      kind: "program",
      template: "codex",
      program: "fake-codex.sh",
      programPath: prog,
      wake: { program: "fake-codex.sh", args: ["exec", "{prompt}"], params: {}, envStrip: [] },
    } as unknown as WorkerEngine;
    const worker = createWorker(
      { agent: "verdict-test", cwd: root, engine, protocols: "code" },
      {
        mcp,
        podUrl: "https://pod.example",
        apiKey: "k",
        selfAgentId: "self",
        claim: async () => ({ kind: "claimed", epoch: 1 }),
        githubPass: () => ({ get: async () => "ghs_app" }),
        say: () => {},
      }
    );
    workers.push(worker);
    await worker.tick();
    await worker.waitForChildren();

    const ended = calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended");
    expect(ended.length).toBeGreaterThan(0);
    for (const c of ended) {
      expect(c.headers["X-Synap-Run-Verdict"]).toBe("blocked");
      expect(decodeURIComponent(c.headers["X-Synap-Run-Reason"]!)).toBe(WHY);
      expect(c.headers["X-Synap-Run-Exit"]).toBe("0");
      expect(c.headers).not.toHaveProperty("X-Synap-Model-Provider");
    }
    const post = calls.find((c) => c.tool === "synap_post_message" && String(c.args.content).startsWith("Result:"));
    expect(post?.args.content).toBe(`Result: blocked — ${WHY}`);
    // The run's own MCP config names Codex, not Claude Code or Anthropic.
    const cfg = JSON.parse(fs.readFileSync(path.join(home, ".synap", "worker", "verdict-test", `mcp-${S}.json`), "utf8")) as {
      mcpServers: Record<string, { headers: Record<string, string> }>;
    };
    const h = cfg.mcpServers[RUN_MCP_SERVER]!.headers;
    expect(h["X-Synap-Conversation"]).toMatch(/^codex:/);
    expect(h).not.toHaveProperty("X-Synap-Model-Provider");
  }, 20_000);
});
