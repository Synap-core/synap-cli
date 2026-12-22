/**
 * The bridge, driven through its real stdin/stdout pump against a fake pod.
 * Rows where a looser bridge disagrees: the conversation headers must reach
 * EVERY request (not just initialize); the pod-minted Mcp-Session-Id must be
 * echoed after initialize; a pod failure must answer the waiting request (a
 * silent drop hangs Claude Code); SSE and JSON bodies both come through; a
 * notification (no id) gets no invented reply.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  bridgeKeyFromEnv,
  conversationHandoffPath,
  followedConversation,
  liveConversationReader,
  modelHandoffPath,
  modelHandoffReader,
  parentWatch,
  runMcpBridge,
  sseEvents,
  toolsListCachePath,
  withConversationMeta,
} from "./mcp-bridge.js";
import { conversationHeaders, claudeCodeConversation, cliConversation } from "./conversation-headers.js";

const SID = "8c34a72b-b1c1-4c37-9c1f-02920b69ccb2";

type Seen = { headers: Record<string, string>; body: string };

async function drive(
  lines: unknown[],
  respond: (body: { id?: number; method?: string }, n: number) => Response,
  headers: Record<string, string> = {}
): Promise<{ seen: Seen[]; out: unknown[] }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on("data", (c) => chunks.push(String(c)));
  const seen: Seen[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    seen.push({ headers: init.headers as Record<string, string>, body: String(init.body) });
    return respond(JSON.parse(String(init.body)), seen.length);
  }) as unknown as typeof fetch;
  const done = runMcpBridge({ url: "https://pod/mcp", apiKey: "k", headers, input, output, fetchImpl, log: () => {} });
  for (const l of lines) input.write(JSON.stringify(l) + "\n");
  input.end();
  await done;
  const out = chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { seen, out };
}

const json = (body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...extra } });

describe("runMcpBridge", () => {
  it("names the conversation on every request and echoes the minted session id", async () => {
    const conv = conversationHeaders(SID, "/Users/a/code");
    const { seen, out } = await drive(
      [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }],
      () => json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } }, { "mcp-session-id": "minted-1" }),
      conv
    );
    expect(seen[0]!.headers["X-Synap-Conversation"]).toBe(`claude-code:${SID}`);
    expect(seen[0]!.headers["X-Synap-Conversation-Cwd"]).toBe("/Users/a/code");
    expect(out).toEqual([{ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } }]);

    // Second connection turn: after initialize, the minted id + version ride along.
    const input = new PassThrough();
    const output = new PassThrough();
    const sent: Record<string, string>[] = [];
    let n = 0;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      sent.push(init.headers as Record<string, string>);
      n += 1;
      return n === 1
        ? json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } }, { "mcp-session-id": "minted-1" })
        : new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    const done = runMcpBridge({ url: "u", apiKey: "k", headers: conv, input, output, fetchImpl, log: () => {} });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    await new Promise((r) => setTimeout(r, 20));
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    input.end();
    await done;
    expect(sent[1]!["Mcp-Session-Id"]).toBe("minted-1");
    expect(sent[1]!["Mcp-Protocol-Version"]).toBe("2025-11-25");
    expect(sent[1]!["X-Synap-Conversation"]).toBe(`claude-code:${SID}`);
  });

  it("a pod failure answers the waiting request; a notification gets no reply", async () => {
    const { out } = await drive(
      [
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ],
      () => new Response("boom", { status: 502 })
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: -32000 } });
    expect((out[0] as { error: { message: string } }).error.message).toContain("HTTP 502");
  });

  it("an SSE body is unwrapped into its messages", async () => {
    const sse = `event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"ok":true}}\n\n`;
    const { out } = await drive([{ jsonrpc: "2.0", id: 3, method: "tools/list" }], () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    );
    expect(out).toEqual([{ jsonrpc: "2.0", id: 3, result: { ok: true } }]);
  });
});

describe("conversation headers", () => {
  it("only a real Claude Code UUID names a conversation", () => {
    expect(claudeCodeConversation(SID.toUpperCase())).toBe(`claude-code:${SID}`);
    expect(claudeCodeConversation("not-a-uuid")).toBeUndefined();
  });

  it("outside Claude Code the run names itself: one id per process, SYNAP_RUN_ID wins", () => {
    const a = conversationHeaders(undefined, "/x")["X-Synap-Conversation"]!;
    expect(a).toMatch(/^synap-cli:[0-9a-f-]{36}$/);
    expect(conversationHeaders(undefined, "/y")["X-Synap-Conversation"]).toBe(a);
    expect(conversationHeaders(undefined, "/x")).not.toHaveProperty("X-Synap-Conversation-Cwd");
    expect(cliConversation({ SYNAP_RUN_ID: "nightly-42" })).toBe("synap-cli:nightly-42");
    expect(cliConversation({ SYNAP_RUN_ID: "bad id" })).toBe(a);
  });

  it("a non-ASCII cwd is dropped, the conversation still sent", () => {
    expect(conversationHeaders(SID, "/Users/é")).toEqual({ "X-Synap-Conversation": `claude-code:${SID}` });
  });

  it("sseEvents keeps an incomplete event for the next chunk", () => {
    expect(sseEvents("data: a\n\ndata: b")).toEqual({ events: ["a"], rest: "data: b" });
  });
});

describe("conversation in _meta", () => {
  const conv = conversationHeaders(SID, "/Users/a/code");

  it("every forwarded request carries live.synap/conversation (and the cwd) in params._meta", async () => {
    const { seen } = await drive(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t", _meta: { keep: 1 } } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      (b) => json({ jsonrpc: "2.0", id: b.id, result: {} }),
      conv
    );
    const bodies = seen.map((s) => JSON.parse(s.body));
    for (const b of bodies) {
      expect(b.params._meta["live.synap/conversation"]).toBe(`claude-code:${SID}`);
      expect(b.params._meta["live.synap/conversationCwd"]).toBe("/Users/a/code");
    }
    expect(bodies.find((b) => b.id === 1).params).toMatchObject({ name: "t", _meta: { keep: 1 } });
  });

  it("leaves responses and header-less bridges untouched", () => {
    const resp = { jsonrpc: "2.0", id: 1, result: {} };
    expect(withConversationMeta(resp, conv)).toEqual(resp);
    const req = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect(withConversationMeta(req, {})).toBe(req);
  });
});

describe("tools/list cache (an account switch must not drop the tools)", () => {
  const list = (names: string[], id = 1) => ({
    jsonrpc: "2.0",
    id,
    result: { tools: names.map((name) => ({ name })) },
  });
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "synap-bridge-cache-"));

  /** One bridge process: sends `tools/list`, the pod answers with `pod`. */
  async function run(
    cacheDir: string,
    pod: (init: RequestInit) => Promise<Response>,
    extra: { apiKey?: string; waitMs?: number; maxAgeMs?: number; params?: unknown } = {}
  ) {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (c) => chunks.push(String(c)));
    const fetchImpl = ((_u: string, init: RequestInit) => pod(init)) as unknown as typeof fetch;
    const done = runMcpBridge({
      url: "https://pod/mcp",
      apiKey: extra.apiKey ?? "k",
      input,
      output,
      fetchImpl,
      log: () => {},
      cacheDir,
      toolsListWaitMs: extra.waitMs ?? 30,
      toolsListMaxAgeMs: extra.maxAgeMs,
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: extra.params }) + "\n");
    input.end();
    await done;
    return chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  const ok = (names: string[]) => async () => json(list(names));
  const down = async () => new Response("bad gateway", { status: 502 });

  it("a good list is cached, then answers when the pod fails", async () => {
    const dir = tmp();
    expect(await run(dir, ok(["a", "b"]))).toEqual([list(["a", "b"])]);
    expect(await run(dir, down)).toEqual([list(["a", "b"])]);
  });

  it("a pod that does not answer in time is answered from the cache, once; a changed list is announced", async () => {
    const dir = tmp();
    await run(dir, ok(["a"]));
    const late = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return json(list(["a", "c"]));
    };
    const out = await run(dir, late);
    expect(out).toEqual([list(["a"]), { jsonrpc: "2.0", method: "notifications/tools/list_changed" }]);
    // the refresh was kept: the next outage serves the NEW list
    expect(await run(dir, down)).toEqual([list(["a", "c"])]);
  });

  it("a late, identical list sends no notification", async () => {
    const dir = tmp();
    await run(dir, ok(["a"]));
    const late = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return json(list(["a"]));
    };
    expect(await run(dir, late)).toEqual([list(["a"])]);
  });

  it("no cache yet: the failure and the slow pod behave as before", async () => {
    const out = await run(tmp(), down);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 1, error: { code: -32000 } });
    const slow = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return json(list(["a"]));
    };
    expect(await run(tmp(), slow)).toEqual([list(["a"])]);
  });

  it("a JSON-RPC error from the pod is not cached and the cache answers it", async () => {
    const dir = tmp();
    const err = async () => json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } });
    expect((await run(dir, err))[0]).toMatchObject({ error: { message: "boom" } });
    await run(dir, ok(["a"]));
    expect(await run(dir, err)).toEqual([list(["a"])]);
  });

  it("a paged list is neither cached nor intercepted", async () => {
    const dir = tmp();
    const paged = async () => json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }], nextCursor: "p2" } });
    await run(dir, paged);
    expect(fs.readdirSync(dir)).toEqual([]);
    await run(dir, ok(["a"]));
    // a request carrying a cursor goes straight to the pod, even when it fails
    const out = await run(dir, down, { params: { cursor: "p2" } });
    expect(out[0]).toMatchObject({ id: 1, error: { code: -32000 } });
  });

  it("the cache belongs to a key: another key never gets this key's tools", async () => {
    const dir = tmp();
    await run(dir, ok(["a"]), { apiKey: "key-1" });
    expect(toolsListCachePath(dir, "https://pod/mcp", "key-1")).not.toBe(toolsListCachePath(dir, "https://pod/mcp", "key-2"));
    expect((await run(dir, down, { apiKey: "key-2" }))[0]).toMatchObject({ error: { code: -32000 } });
    expect(fs.readFileSync(toolsListCachePath(dir, "https://pod/mcp", "key-1"), "utf8")).not.toContain("key-1");
  });

  it("a cache older than the max age is not served", async () => {
    const dir = tmp();
    await run(dir, ok(["a"]));
    await new Promise((r) => setTimeout(r, 20));
    expect((await run(dir, down, { maxAgeMs: 5 }))[0]).toMatchObject({ error: { code: -32000 } });
  });
});

describe("model hand-off (synap-bridge writes what the conversation runs on)", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "synap-bridge-model-"));
  let tick = 1_700_000_000;
  /** Writes the file as the plugin does, with a fresh mtime so a rewrite is always seen. */
  const handOff = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    tick += 10;
    fs.utimesSync(file, tick, tick);
  };

  it("the path is the plugin's: ~/.synap/run/claude-code-<id>.json; an id that walks a path names none", () => {
    expect(modelHandoffPath(SID, "/home/a")).toBe(`/home/a/.synap/run/claude-code-${SID}.json`);
    for (const bad of [undefined, "", "../x", "a/b", "..", ".hidden", "a b", "a".repeat(129)]) {
      expect(modelHandoffPath(bad, "/home/a")).toBeUndefined();
    }
    expect(modelHandoffPath(SID, "relative/home")).toBeUndefined();
  });

  it("present, changed, missing, invalid: the headers follow the file, never a guess", () => {
    const file = modelHandoffPath(SID, tmp())!;
    const read = modelHandoffReader(file);
    // Missing: no headers, no error.
    expect(read()).toEqual({});
    handOff(file, JSON.stringify({ model: "claude-opus-5-5", provider: "anthropic", at: 1 }));
    expect(read()).toEqual({ "X-Synap-Model": "claude-opus-5-5", "X-Synap-Model-Provider": "anthropic" });
    // A /model switch rewrites the file: the next request names the new model.
    handOff(file, JSON.stringify({ model: "claude-sonnet-5-5", provider: "zai", at: 2 }));
    expect(read()).toEqual({ "X-Synap-Model": "claude-sonnet-5-5", "X-Synap-Model-Provider": "zai" });
    // Unknown model (null) or one the pod would drop: the provider alone.
    handOff(file, JSON.stringify({ model: null, provider: "anthropic", at: 3 }));
    expect(read()).toEqual({ "X-Synap-Model-Provider": "anthropic" });
    handOff(file, JSON.stringify({ model: "https://api.z.ai/v1", provider: "https://api.z.ai", at: 4 }));
    expect(read()).toEqual({});
    // Not JSON, or not an object: nothing.
    handOff(file, "{\"model\": \"claude-op");
    expect(read()).toEqual({});
    handOff(file, "null");
    expect(read()).toEqual({});
    // The file goes (the session ended): nothing, not the last value.
    handOff(file, JSON.stringify({ model: "claude-opus-5-5", provider: "anthropic", at: 5 }));
    expect(read()["X-Synap-Model"]).toBe("claude-opus-5-5");
    fs.rmSync(file);
    expect(read()).toEqual({});
    // No file named (no Claude Code id): nothing.
    expect(modelHandoffReader(undefined)()).toEqual({});
  });

  it("an unchanged file is not read again", () => {
    const file = modelHandoffPath(SID, tmp())!;
    handOff(file, JSON.stringify({ model: "claude-opus-5-5", provider: "anthropic", at: 1 }));
    const read = modelHandoffReader(file);
    const spy = vi.spyOn(fs, "readFileSync");
    try {
      read();
      read();
      read();
      expect(spy.mock.calls.filter((c) => c[0] === file).length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("every forwarded request carries the model the file names at that moment", async () => {
    const file = modelHandoffPath(SID, tmp())!;
    handOff(file, JSON.stringify({ model: "claude-opus-5-5", provider: "anthropic", at: 1 }));
    const input = new PassThrough();
    const output = new PassThrough();
    const sent: Record<string, string>[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      sent.push(init.headers as Record<string, string>);
      const id = JSON.parse(String(init.body)).id;
      return json({ jsonrpc: "2.0", id, result: {} });
    }) as unknown as typeof fetch;
    const conv = conversationHeaders(SID, "/Users/a/code");
    const done = runMcpBridge({ url: "u", apiKey: "k", headers: conv, input, output, fetchImpl, log: () => {}, modelFile: file });
    const call = async (id: number) => {
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "synap_ask" } }) + "\n");
      await new Promise((r) => setTimeout(r, 20));
    };
    await call(1);
    handOff(file, JSON.stringify({ model: "claude-sonnet-5-5", provider: "anthropic", at: 2 }));
    await call(2);
    fs.rmSync(file);
    await call(3);
    input.end();
    await done;
    expect(sent.map((h) => h["X-Synap-Model"])).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", undefined]);
    expect(sent.map((h) => h["X-Synap-Model-Provider"])).toEqual(["anthropic", "anthropic", undefined]);
    // The conversation headers are untouched.
    expect(sent.every((h) => h["X-Synap-Conversation"] === `claude-code:${SID}`)).toBe(true);
  });
});

describe("the live conversation (a /clear or /branch moves the process to another id, finding 4902e762)", () => {
  const PROC = "host-a:4242:1795231258000";
  const BRANCH = "0b7f8d4e-1c2a-4e3b-9a5d-6f7e8d9c0b1a";
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "synap-bridge-live-"));
  let tick = 1_700_000_000;
  const handOff = (file: string, said: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof said === "string" ? said : JSON.stringify(said));
    tick += 10;
    fs.utimesSync(file, tick, tick);
  };

  it("the path is the plugin's: ~/.synap/run/claude-code-process-<pid>.json; no pid names none", () => {
    expect(conversationHandoffPath(4242, "/home/a")).toBe("/home/a/.synap/run/claude-code-process-4242.json");
    for (const bad of [0, 1, -3, 1.5, Number.NaN]) expect(conversationHandoffPath(bad, "/home/a")).toBeUndefined();
    expect(conversationHandoffPath(4242, "relative/home")).toBeUndefined();
  });

  it("only this process's file, naming a Claude Code id, moves it; anything else is no move", () => {
    const file = conversationHandoffPath(4242, tmp())!;
    const live = liveConversationReader(file, PROC);
    expect(live()).toBeUndefined(); // no file yet
    handOff(file, { sessionId: BRANCH, process: PROC, at: 1 });
    expect(live()).toBe(BRANCH);
    // Upper-case is the same id, as the conversation header writes it.
    handOff(file, { sessionId: BRANCH.toUpperCase(), process: PROC, at: 2 });
    expect(live()).toBe(BRANCH);
    // A reused pid: the file is another process's.
    handOff(file, { sessionId: BRANCH, process: "host-a:4242:1", at: 3 });
    expect(live()).toBeUndefined();
    // Not a Claude Code id, no process, not JSON: never a guess.
    handOff(file, { sessionId: "../../etc", process: PROC, at: 4 });
    expect(live()).toBeUndefined();
    handOff(file, { sessionId: BRANCH, at: 5 });
    expect(live()).toBeUndefined();
    handOff(file, "{\"sessionId\": ");
    expect(live()).toBeUndefined();
    // Gone: no move, not the last value.
    handOff(file, { sessionId: BRANCH, process: PROC, at: 6 });
    expect(live()).toBe(BRANCH);
    fs.rmSync(file);
    expect(live()).toBeUndefined();
    // No process to check against (outside Claude Code): nothing is read.
    handOff(file, { sessionId: BRANCH, process: PROC, at: 7 });
    expect(liveConversationReader(file, undefined)()).toBeUndefined();
  });

  it("after a /branch, the next request names the branch: headers, _meta and the model file", async () => {
    const home = tmp();
    const file = conversationHandoffPath(4242, home)!;
    handOff(modelHandoffPath(SID, home)!, { model: "claude-opus-5-5", provider: "anthropic", at: 1 });
    handOff(modelHandoffPath(BRANCH, home)!, { model: "claude-sonnet-5-5", provider: "anthropic", at: 1 });
    const conversation = followedConversation({
      spawnId: SID,
      processId: PROC,
      handoffFile: file,
      cwd: "/Users/a/code",
      home,
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const sent: Array<{ headers: Record<string, string>; body: { params?: { _meta?: Record<string, string> } } }> = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push({ headers: init.headers as Record<string, string>, body });
      return json({ jsonrpc: "2.0", id: body.id, result: {} });
    }) as unknown as typeof fetch;
    const done = runMcpBridge({
      url: "u",
      apiKey: "k",
      headers: conversation.headers,
      modelFile: conversation.modelFile,
      input,
      output,
      fetchImpl,
      log: () => {},
    });
    const call = async (id: number) => {
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "synap_capture" } }) + "\n");
      await new Promise((r) => setTimeout(r, 20));
    };
    await call(1); // before the plugin wrote anything: the spawn-time id
    handOff(file, { sessionId: BRANCH, process: PROC, at: 2 }); // the /branch
    await call(2);
    handOff(file, { sessionId: SID, process: PROC, at: 3 }); // /resume back to the parent
    await call(3);
    input.end();
    await done;
    expect(sent.map((s) => s.headers["X-Synap-Conversation"])).toEqual([
      `claude-code:${SID}`,
      `claude-code:${BRANCH}`,
      `claude-code:${SID}`,
    ]);
    expect(sent.map((s) => s.body.params?._meta?.["live.synap/conversation"])).toEqual([
      `claude-code:${SID}`,
      `claude-code:${BRANCH}`,
      `claude-code:${SID}`,
    ]);
    expect(sent.map((s) => s.headers["X-Synap-Model"])).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-opus-5-5",
    ]);
    // The process and the cwd ride along unchanged.
    expect(sent.every((s) => s.headers["X-Synap-Process"] === PROC)).toBe(true);
    expect(sent.every((s) => s.headers["X-Synap-Conversation-Cwd"] === "/Users/a/code")).toBe(true);
  });

  it("CONTROL: another process's file never moves this bridge", async () => {
    const home = tmp();
    const file = conversationHandoffPath(4242, home)!;
    handOff(file, { sessionId: BRANCH, process: "host-b:4242:99", at: 1 });
    const conversation = followedConversation({ spawnId: SID, processId: PROC, handoffFile: file, cwd: "/c", home });
    expect(conversation.headers()["X-Synap-Conversation"]).toBe(`claude-code:${SID}`);
    expect(conversation.modelFile()).toBe(modelHandoffPath(SID, home));
  });
});

describe("an orphaned bridge exits (dogfood 13 Dec 2026: ~50 bridges, the oldest up 5 days)", () => {
  /** A pod that never answers until the request is aborted. */
  const hanging = (aborted: string[]) =>
    ((_u: string, init: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener("abort", () => {
          aborted.push(String(init.body));
          rej(new Error("aborted"));
        });
      })) as unknown as typeof fetch;

  it("its parent gone while stdin stays open: it stops at once, its pending request abandoned", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const aborted: string[] = [];
    let gone = false;
    const done = runMcpBridge({
      url: "https://pod/mcp",
      apiKey: "k",
      input,
      output,
      fetchImpl: hanging(aborted),
      log: () => {},
      parentGone: () => gone,
      parentCheckMs: 5,
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }) + "\n");
    await new Promise((r) => setTimeout(r, 30));
    gone = true;
    await done; // never ends without the watch: stdin is still open
    expect(aborted).toHaveLength(1);
  });

  it("stdin closed with a request the pod never answers: it ends after the grace, not never", async () => {
    const input = new PassThrough();
    const aborted: string[] = [];
    const done = runMcpBridge({ url: "https://pod/mcp", apiKey: "k", input, output: new PassThrough(), fetchImpl: hanging(aborted), log: () => {}, endGraceMs: 20 });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }) + "\n");
    input.end();
    await done;
    expect(aborted).toHaveLength(1);
  });

  it("parentWatch: gone when this process was handed to another parent, or the parent no longer exists", () => {
    expect(parentWatch(4242, { ppid: () => 4242, alive: () => true })()).toBe(false);
    expect(parentWatch(4242, { ppid: () => 1, alive: () => true })()).toBe(true);
    expect(parentWatch(4242, { ppid: () => 4242, alive: () => false })()).toBe(true);
    // A bridge started with no real parent (pid 1) is never "orphaned" by this rule.
    expect(parentWatch(1, { ppid: () => 1, alive: () => true })()).toBe(false);
    // The live default reads this very process's parent: alive.
    expect(parentWatch(process.ppid)()).toBe(false);
  });
});

describe("bridgeKeyFromEnv", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "synap-bridge-key-"));

  it("reads the key file before any env key, so the key needs no env", () => {
    const file = path.join(dir(), "k.key");
    fs.writeFileSync(file, "from_file\n");
    expect(bridgeKeyFromEnv({ SYNAP_MCP_API_KEY_FILE: file, SYNAP_MCP_API_KEY: "a", SYNAP_HUB_API_KEY: "b" })).toBe("from_file");
  });

  it("a named file that is missing or empty fails, never falls back to the inherited key", () => {
    const d = dir();
    expect(() => bridgeKeyFromEnv({ SYNAP_MCP_API_KEY_FILE: path.join(d, "missing"), SYNAP_HUB_API_KEY: "b" })).toThrow();
    const empty = path.join(d, "empty");
    fs.writeFileSync(empty, "\n");
    expect(() => bridgeKeyFromEnv({ SYNAP_MCP_API_KEY_FILE: empty, SYNAP_HUB_API_KEY: "b" })).toThrow(/empty/);
  });

  it("keeps the env keys for registrations made before the file", () => {
    expect(bridgeKeyFromEnv({ SYNAP_MCP_API_KEY: "a", SYNAP_HUB_API_KEY: "b" })).toBe("a");
    expect(bridgeKeyFromEnv({ SYNAP_HUB_API_KEY: "b" })).toBe("b");
    expect(bridgeKeyFromEnv({})).toBeUndefined();
  });
});
