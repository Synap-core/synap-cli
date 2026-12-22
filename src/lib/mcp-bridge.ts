/**
 * The stdio MCP bridge — `synap mcp bridge`.
 *
 * WHY IT EXISTS: a Claude Code conversation's own id is what lets a person
 * reopen the agent that did a piece of work (`claude --resume <id>`). Claude
 * Code hands that id to a STDIO MCP server (`CLAUDE_CODE_SESSION_ID`, plus its
 * cwd) but never to an HTTP one — tested against 2.1.296: `${VAR}` in `headers`
 * is sent literally and `headersHelper` runs without it. So Claude Code spawns
 * this bridge over stdio, and the bridge forwards every JSON-RPC message to the
 * pod's Streamable-HTTP `/mcp`, adding `X-Synap-Conversation` +
 * `X-Synap-Conversation-Cwd`. The pod reads the header as the conversation half
 * of the client key, so every session the conversation touches records it.
 *
 * Transparent by design: it never parses tool payloads, only the envelope
 * (ids, for an error reply when the pod cannot be reached — a request with no
 * reply hangs the client). The pod is stateless, so there is no server→client
 * GET stream to hold open.
 *
 * ONE method is not transparent: `tools/list`. Claude Code asks for it once per
 * spawn and never retries a failure, so a bridge restarted in a herd (an account
 * switch moves every session at once) that meets a slow pod leaves the synap
 * tools absent for the process's whole life. The bridge keeps the last good list
 * on disk per (pod URL, key) and, when the pod fails or has not answered within
 * `toolsListWaitMs`, answers from it; the real call carries on in the background
 * and a changed list is announced with `notifications/tools/list_changed` (the
 * pod declares `tools.listChanged`). No cache yet = today's behaviour exactly.
 *
 * THE LIVE CONVERSATION: Claude Code hands a stdio server its session id once,
 * at spawn, and a `/clear`, `/branch` or `/resume` moves the process to another
 * id without respawning it (finding 4902e762). The synap-bridge plugin sees the
 * move (SessionStart `clear` / `fork` / `resume`, 0.20.0) and writes the id the
 * process runs under now to `~/.synap/run/claude-code-process-<pid>.json`
 * (`{"sessionId", "process", "at"}`, `conversationHandoffPath`). The bridge
 * reads it for its Claude Code process (the parent) before every request and
 * names THAT conversation (`liveConversationReader`): the headers, `_meta` and
 * the model file follow it. Only a file whose `process` is this bridge's own
 * Claude Code process counts (a reused pid is another process); missing,
 * unreadable or foreign = the spawn-time id, as before. Without the plugin
 * nothing moves the id: CLI calls still send the live one (`hub-client.ts`).
 *
 * THE MODEL: Claude Code gives a stdio server no model, and a plugin can set no
 * header on another MCP server's requests. The synap-bridge plugin (0.14.0)
 * writes what the conversation runs on to `~/.synap/run/claude-code-<id>.json`
 * (`{"model", "provider", "at"}`) whenever it changes; the bridge reads that
 * file for its spawn-time id and adds `X-Synap-Model` / `X-Synap-Model-
 * Provider` (re-read only when the file changed). Missing, unreadable or
 * invalid = no model headers, never an error, never a guess. After a `/clear`
 * the plugin writes under the new id, which the bridge reads as soon as the
 * live conversation names it.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { writeFileAtomic } from "./atomic-file.js";
import {
  CONVERSATION_CWD_HEADER,
  CONVERSATION_CWD_META_KEY,
  CONVERSATION_HEADER,
  CONVERSATION_META_KEY,
  claudeCodeConversation,
  mcpBridgeHeaders,
  modelHeaders,
} from "./conversation-headers.js";

type JsonRpcId = string | number;
type JsonRpcMessage = { jsonrpc?: string; id?: JsonRpcId | null; method?: string; result?: unknown };

/**
 * The key the bridge sends, from its environment. `SYNAP_MCP_API_KEY_FILE` (a
 * 0600 file `synap connect` writes) comes first: the key is then in no command
 * line and in no process environment (finding 27c553bf). `SYNAP_MCP_API_KEY`
 * is kept for registrations made before the file existed. A named file that
 * cannot be read, or is empty, is an error, never a fall back to the inherited
 * `SYNAP_HUB_API_KEY` (which may be another identity's key).
 */
export function bridgeKeyFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const file = env.SYNAP_MCP_API_KEY_FILE;
  if (file) {
    const key = fs.readFileSync(file, "utf8").trim();
    if (!key) throw new Error(`SYNAP_MCP_API_KEY_FILE ${file} is empty`);
    return key;
  }
  return env.SYNAP_MCP_API_KEY || env.SYNAP_HUB_API_KEY || undefined;
}

export interface McpBridgeOptions {
  url: string;
  apiKey: string;
  /**
   * Extra headers on every request (the conversation headers). A function is
   * asked again for each request, so the headers follow a conversation that
   * moved (`liveConversationReader`).
   */
  headers?: Record<string, string> | (() => Record<string, string>);
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Where the last good tools/list is kept. Default `~/.synap/cache`. */
  cacheDir?: string;
  /** How long a tools/list may wait for the pod before the cache answers. Default 5 s. */
  toolsListWaitMs?: number;
  /** How long a cached list may be served at all. Default 7 days. */
  toolsListMaxAgeMs?: number;
  /**
   * The model hand-off file the synap-bridge plugin writes (`modelHandoffPath`);
   * absent = no model headers. A function is asked again for each request.
   */
  modelFile?: string | (() => string | undefined);
  /**
   * True once the process that spawned the bridge is gone (`parentWatch`): the
   * bridge then stops at once, its pending requests abandoned. Absent = not watched.
   */
  parentGone?: () => boolean;
  /** How often `parentGone` is asked. Default 10 s. */
  parentCheckMs?: number;
  /** After stdin closes, how long the requests still in flight may take to answer. Default 5 s. */
  endGraceMs?: number;
}

/**
 * Whether the bridge's parent (Claude Code) is gone: this process was handed to
 * another parent (`process.ppid` is no longer `parentPid`), or `parentPid` no
 * longer exists. A bridge whose parent died without closing its stdin (a pipe
 * another process still holds) otherwise lives on for days (dogfood 13 Dec
 * 2026: ~50 of them, the oldest up 5 days).
 */
export function parentWatch(
  parentPid: number,
  read: { ppid?: () => number; alive?: (pid: number) => boolean } = {}
): () => boolean {
  const ppid = read.ppid ?? (() => process.ppid);
  const alive =
    read.alive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        // EPERM: it exists, owned by someone else.
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    });
  return () => parentPid > 1 && (ppid() !== parentPid || !alive(parentPid));
}

/** A Claude Code session id as a file name, as synap-bridge names it: nothing that walks a path. */
const SESSION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * `~/.synap/run/claude-code-<session id>.json`, the file the synap-bridge
 * plugin writes the conversation's model and provider to (its
 * `modelHandoffPath`). Undefined without an id, or with one that could name
 * another file.
 */
export function modelHandoffPath(sessionId: string | undefined, home: string = os.homedir()): string | undefined {
  const id = sessionId?.trim();
  if (!id || !SESSION_FILE_NAME.test(id) || !path.isAbsolute(home)) return undefined;
  return path.join(home, ".synap", "run", `claude-code-${id}.json`);
}

/**
 * The model headers from the hand-off file, read again only when the file
 * changed (stat: mtime, size, inode). A missing, unreadable or invalid file is
 * no headers; the values go through `modelHeaders` (a model the pod would
 * drop, or a provider that is not a slug, is left out).
 */
export function modelHandoffReader(
  fileOf: string | undefined | (() => string | undefined)
): () => Record<string, string> {
  let seen: string | undefined;
  let headers: Record<string, string> = {};
  return () => {
    const file = typeof fileOf === "function" ? fileOf() : fileOf;
    if (!file) return {};
    let stamp: string;
    try {
      const st = fs.statSync(file);
      stamp = `${file}:${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      seen = undefined;
      headers = {};
      return headers; // no file: this conversation's model is unknown
    }
    if (stamp === seen) return headers;
    seen = stamp;
    try {
      const said = JSON.parse(fs.readFileSync(file, "utf8")) as { model?: unknown; provider?: unknown };
      headers = modelHeaders(
        typeof said?.model === "string" ? said.model : undefined,
        typeof said?.provider === "string" ? said.provider : undefined
      );
    } catch {
      headers = {}; // unreadable or not JSON: unknown, never a guess
    }
    return headers;
  };
}

/**
 * `~/.synap/run/claude-code-process-<pid>.json`, where the synap-bridge plugin
 * says which Claude Code session id the process `pid` runs under now (its
 * `conversationHandoffPath`). Undefined for a pid that is not one.
 */
export function conversationHandoffPath(pid: number, home: string = os.homedir()): string | undefined {
  if (!Number.isInteger(pid) || pid <= 1 || !path.isAbsolute(home)) return undefined;
  return path.join(home, ".synap", "run", `claude-code-process-${pid}.json`);
}

/**
 * The Claude Code session id the hand-off file names for `processId` (this
 * bridge's Claude Code process, `claudeCodeProcess`), read again only when the
 * file changed. Undefined when there is no file, no process to check it
 * against, a file written for another process (a reused pid), or an id that is
 * not a Claude Code session id: the caller then keeps its spawn-time id.
 */
export function liveConversationReader(
  file: string | undefined,
  processId: string | undefined
): () => string | undefined {
  let seen: string | undefined;
  let live: string | undefined;
  return () => {
    if (!file || !processId) return undefined;
    let stamp: string;
    try {
      const st = fs.statSync(file);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      seen = undefined;
      live = undefined;
      return live; // no file: nothing says the conversation moved
    }
    if (stamp === seen) return live;
    seen = stamp;
    try {
      const said = JSON.parse(fs.readFileSync(file, "utf8")) as { sessionId?: unknown; process?: unknown };
      const id = typeof said?.sessionId === "string" ? said.sessionId.trim().toLowerCase() : "";
      live = said?.process === processId && claudeCodeConversation(id) ? id : undefined;
    } catch {
      live = undefined; // unreadable or not JSON: never a guess
    }
    return live;
  };
}

/**
 * The bridge's conversation, followed: the headers and the model file of the
 * id the Claude Code process runs under now (`liveConversationReader`), else
 * of the spawn-time id. What `synap mcp bridge` hands `runMcpBridge`.
 */
export function followedConversation(o: {
  /** `CLAUDE_CODE_SESSION_ID` at spawn. */
  spawnId: string | undefined;
  /** This bridge's Claude Code process (`claudeCodeProcess`), undefined outside Claude Code. */
  processId: string | undefined;
  /** `conversationHandoffPath(process.ppid)`. */
  handoffFile: string | undefined;
  cwd: string;
  home?: string;
}): { headers: () => Record<string, string>; modelFile: () => string | undefined } {
  const live = liveConversationReader(o.handoffFile, o.processId);
  const now = () => live() ?? o.spawnId;
  return {
    headers: () => mcpBridgeHeaders(now(), o.cwd, o.processId),
    modelFile: () => modelHandoffPath(now(), o.home),
  };
}

const TOOLS_LIST_WAIT_MS = 5_000;
const TOOLS_LIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** The background refresh after a cache answer must not hold the process open for ever. */
const TOOLS_LIST_REFRESH_LIMIT_MS = 60_000;

type ToolsListCache = { savedAt: number; result: { tools: unknown[] } };

/** One file per (MCP URL, key): the list depends on the key's profile and the URL's lens. */
export function toolsListCachePath(dir: string, url: string, apiKey: string): string {
  const h = createHash("sha256").update(`${url}\n${apiKey}`).digest("hex").slice(0, 24);
  return path.join(dir, `mcp-tools-${h}.json`);
}

/** A plain first-page tools/list REQUEST: the only shape the cache can stand in for. */
function isPlainToolsList(msg: unknown): msg is { id: JsonRpcId; method: string; params?: { cursor?: unknown } } {
  if (!msg || Array.isArray(msg) || typeof msg !== "object") return false;
  const m = msg as JsonRpcMessage & { params?: { cursor?: unknown } };
  return (
    m.method === "tools/list" &&
    (typeof m.id === "string" || typeof m.id === "number") &&
    (m.params?.cursor === undefined || m.params.cursor === null)
  );
}

/** The reply's `result.tools` when it is a complete (single-page) list, else undefined. */
function completeToolsResult(payload: unknown): { tools: unknown[] } | undefined {
  if (!payload || Array.isArray(payload) || typeof payload !== "object") return undefined;
  const r = (payload as JsonRpcMessage).result as { tools?: unknown; nextCursor?: unknown } | undefined;
  if (!r || !Array.isArray(r.tools) || r.nextCursor) return undefined;
  return r as { tools: unknown[] };
}

/** Ids of the REQUESTS in a message (a batch may carry several). */
function requestIds(msg: unknown): JsonRpcId[] {
  const items = Array.isArray(msg) ? msg : [msg];
  return items
    .filter(
      (m): m is JsonRpcMessage =>
        !!m && typeof m === "object" && typeof (m as JsonRpcMessage).method === "string"
    )
    .map((m) => m.id)
    .filter((id): id is JsonRpcId => typeof id === "string" || typeof id === "number");
}

/**
 * The line with `params._meta["live.synap/conversation"]` (and the cwd) set on
 * every request, from the same conversation the headers carry, for a path that
 * cannot set headers. The header still wins at the pod. Responses, and a line
 * that is not an object, pass through untouched.
 */
export function withConversationMeta(msg: unknown, headers: Record<string, string> | undefined): unknown {
  const conversation = headers?.[CONVERSATION_HEADER];
  if (!conversation) return msg;
  const cwd = headers?.[CONVERSATION_CWD_HEADER];
  const stamp = (m: unknown) => {
    if (!m || typeof m !== "object" || typeof (m as JsonRpcMessage).method !== "string") return m;
    const params = ((m as { params?: unknown }).params ?? {}) as Record<string, unknown>;
    if (typeof params !== "object" || Array.isArray(params)) return m;
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    return {
      ...(m as object),
      params: {
        ...params,
        _meta: {
          ...meta,
          [CONVERSATION_META_KEY]: conversation,
          ...(cwd ? { [CONVERSATION_CWD_META_KEY]: cwd } : {}),
        },
      },
    };
  };
  return Array.isArray(msg) ? msg.map(stamp) : stamp(msg);
}

/** Parse SSE text into the `data:` payload of each complete event. */
export function sseEvents(buffer: string): { events: string[]; rest: string } {
  const events: string[] = [];
  const blocks = buffer.split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? "";
  for (const block of blocks) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data) events.push(data);
  }
  return { events, rest };
}

/**
 * Pump stdin → pod → stdout until stdin closes and the requests in flight have
 * answered (at most `endGraceMs` more), or until its parent is gone
 * (`parentGone`, at once). Resolves when done; never rejects (failures become
 * JSON-RPC errors).
 */
export async function runMcpBridge(opts: McpBridgeOptions): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const doFetch = opts.fetchImpl ?? fetch;
  const log = opts.log ?? ((line: string) => process.stderr.write(`[synap mcp bridge] ${line}\n`));
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  const inFlight = new Set<Promise<void>>();
  const ranOn = modelHandoffReader(opts.modelFile);
  /** Aborted when the parent is gone: every request still waiting on the pod stops. */
  const stopped = new AbortController();

  const write = (msg: unknown) => {
    if (msg && typeof msg === "object") {
      const m = msg as JsonRpcMessage;
      const v = (m.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      if (typeof v === "string") protocolVersion = v;
    }
    output.write(JSON.stringify(msg) + "\n");
  };
  const writeAll = (payload: unknown) =>
    Array.isArray(payload) ? payload.forEach(write) : write(payload);
  const fail = (ids: JsonRpcId[], message: string) => {
    log(message);
    for (const id of ids) write({ jsonrpc: "2.0", id, error: { code: -32000, message } });
  };

  const cacheDir = opts.cacheDir ?? path.join(os.homedir(), ".synap", "cache");
  const cacheFile = toolsListCachePath(cacheDir, opts.url, opts.apiKey);
  const readCache = (): ToolsListCache | undefined => {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as ToolsListCache;
      const fresh = Date.now() - c.savedAt <= (opts.toolsListMaxAgeMs ?? TOOLS_LIST_MAX_AGE_MS);
      return fresh && completeToolsResult({ result: c.result }) ? c : undefined;
    } catch {
      return undefined; // absent or unreadable: no cache, the pod answers alone
    }
  };
  const writeCache = (result: { tools: unknown[] }) => {
    try {
      writeFileAtomic(cacheFile, JSON.stringify({ savedAt: Date.now(), result }));
    } catch (err) {
      log(`could not write the tools cache: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /** POST one message to the pod; what comes back goes to `emit`, a failure to `onFail`. */
  const headersNow = () => (typeof opts.headers === "function" ? opts.headers() : opts.headers);

  const send = async (
    msg: unknown,
    ids: JsonRpcId[],
    emit: (payload: unknown) => void,
    onFail: (ids: JsonRpcId[], message: string) => void,
    signal?: AbortSignal
  ) => {
    const emitAll = (payload: unknown) => (Array.isArray(payload) ? payload.forEach(emit) : emit(payload));
    // The conversation as it is NOW: a /clear or /branch since the last request moves it.
    const conversation = headersNow();
    const abort = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, stopped.signal]) : (signal ?? stopped.signal);
    try {
      const res = await doFetch(opts.url, {
        signal: abort,
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
          ...(protocolVersion ? { "Mcp-Protocol-Version": protocolVersion } : {}),
          ...conversation,
          ...ranOn(),
        },
        body: JSON.stringify(withConversationMeta(msg, conversation)),
      });
      const minted = res.headers.get("mcp-session-id");
      if (minted) sessionId = minted;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        onFail(ids, `Synap pod answered HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
        return;
      }
      const type = res.headers.get("content-type") ?? "";
      if (type.includes("text/event-stream") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
          const { events, rest } = sseEvents(done ? buffer + "\n\n" : buffer);
          buffer = rest;
          for (const data of events) {
            try {
              emitAll(JSON.parse(data));
            } catch {
              log("dropped an event that is not JSON");
            }
          }
          if (done) break;
        }
        return;
      }
      const text = await res.text();
      if (text.trim()) emitAll(JSON.parse(text));
    } catch (err) {
      onFail(ids, `Synap pod unreachable at ${opts.url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const forward = async (line: string) => {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      log("dropped a line that is not JSON");
      return;
    }
    if (isPlainToolsList(msg)) return forwardToolsList(msg);
    await send(msg, requestIds(msg), write, fail);
  };

  const sleep = (ms: number) => new Promise<"slow">((r) => setTimeout(() => r("slow"), ms).unref?.());

  /**
   * tools/list through the cache. The pod's reply is collected rather than
   * written, so that exactly ONE reply per id reaches Claude Code: the pod's
   * when it is good and in time, else the cache's (and the pod's late reply
   * then only refreshes the cache).
   */
  const forwardToolsList = async (msg: { id: JsonRpcId }) => {
    const collected: unknown[] = [];
    let failure: { ids: JsonRpcId[]; message: string } | undefined;
    const settled = send(
      msg,
      [msg.id],
      (p) => collected.push(p),
      (ids, message) => {
        failure = { ids, message };
      },
      AbortSignal.timeout(TOOLS_LIST_REFRESH_LIMIT_MS)
    ).then(() => "done" as const);
    const first = await Promise.race([settled, sleep(opts.toolsListWaitMs ?? TOOLS_LIST_WAIT_MS)]);
    const cached = readCache();
    const goodResult = () =>
      failure ? undefined : completeToolsResult(collected.find((c) => (c as JsonRpcMessage)?.id === msg.id));
    const serveCache = (why: string) => {
      log(`${why}: answering tools/list from the cache saved ${Math.round((Date.now() - cached!.savedAt) / 1000)}s ago`);
      write({ jsonrpc: "2.0", id: msg.id, result: cached!.result });
    };

    if (first === "done") {
      const fresh = goodResult();
      if (fresh) {
        writeCache(fresh);
        collected.forEach(write);
      } else if (cached) {
        serveCache(failure ? failure.message : "the pod's tools/list was not a list");
      } else if (failure) {
        fail(failure.ids, failure.message);
      } else {
        collected.forEach(write);
      }
      return;
    }

    // The pod is slow. No cache: wait for it, exactly as without one.
    if (!cached) {
      await settled;
      const fresh = goodResult();
      if (fresh) writeCache(fresh);
      if (failure) fail(failure.ids, failure.message);
      else collected.forEach(write);
      return;
    }
    serveCache(`the pod has not answered tools/list in ${opts.toolsListWaitMs ?? TOOLS_LIST_WAIT_MS}ms`);
    await settled;
    const fresh = goodResult();
    if (!fresh) return; // still failing: the cached list stays what Claude Code has
    writeCache(fresh);
    if (JSON.stringify(fresh.tools) !== JSON.stringify(cached.result.tools)) {
      write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let parentTimer: ReturnType<typeof setInterval> | undefined;
  if (opts.parentGone) {
    const gone = opts.parentGone;
    parentTimer = setInterval(() => {
      if (!gone()) return;
      clearInterval(parentTimer);
      log("the process that started this bridge is gone: stopping");
      stopped.abort();
      rl.close();
    }, opts.parentCheckMs ?? 10_000);
    parentTimer.unref?.();
  }
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (!line) continue;
      const p = forward(line).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
  } finally {
    clearInterval(parentTimer);
  }
  if (stopped.signal.aborted || !inFlight.size) return;
  // stdin closed: the client is going; a request the pod never answers must not keep the bridge alive.
  let grace: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([
    Promise.all(inFlight).then(() => false),
    new Promise<boolean>((r) => {
      grace = setTimeout(() => r(true), opts.endGraceMs ?? 5_000);
    }),
  ]);
  clearTimeout(grace);
  if (late) {
    log(`stdin closed; ${inFlight.size} request(s) still waiting on the pod were abandoned`);
    stopped.abort();
  }
}
