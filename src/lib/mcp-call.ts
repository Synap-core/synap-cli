/**
 * A minimal MCP `tools/call` client over the pod's Streamable-HTTP `/mcp` door.
 *
 * For CLI commands that must read an AGENT-facing tool as a named agent: the
 * worker reads `synap_orient`'s `handedToYou`, and the Hub `/orient` REST door
 * refuses grant-scoped agent keys (GRANT_DOOR_UNSUPPORTED) while the MCP door
 * serves them. One MCP session per client, re-initialised once if the pod
 * forgets it. Replies may be plain JSON or SSE; both are read.
 *
 * A FAILED call is never an empty result: transport and JSON-RPC errors throw,
 * and a tool error comes back as `isError: true` with the pod's text.
 *
 * A reply the pod CUT throws too (`McpReplyCappedError`): since backend#906
 * every MCP reply over the pod's cap (16,000 characters) comes back as
 * `{truncated: {...}, head}`, valid JSON that holds none of the fields a
 * machine reads. The `head` is never parsed: a caller asks for less (a page,
 * a narrowing parameter) or reads an uncapped door.
 */

/** A reply the pod cut at its reply cap: names the tool, the size, the cap and how to narrow. */
import { clientHeader } from "./conversation-headers.js";

export class McpReplyCappedError extends Error {
  constructor(
    readonly tool: string,
    readonly totalChars: number | null,
    readonly limit: number | null,
    readonly how: string | null,
    /** The reply's HTTP headers: a cut reply still answered the call (the worker's poll reads `X-Synap-Fenced` there). */
    readonly headers?: Headers
  ) {
    super(
      `${tool}'s reply was cut by the pod's reply cap (${totalChars ?? "?"} characters, the limit is ${limit ?? "?"})` +
        `; this synap must ask for less${how ? `: ${how}` : ""}`
    );
    this.name = "McpReplyCappedError";
  }
}

/** The pod's reply-cap envelope (`{truncated:{reason,totalChars,...}, head}`), or null for any other reply. */
export function readCapEnvelope(text: string): { totalChars: number | null; limit: number | null; how: string | null } | null {
  // Wherever the key sits: a pod may wrap the envelope (orient's `yourTools`, before backend#932).
  if (!text.includes('"truncated":{')) return null;
  let d: { truncated?: { reason?: unknown; totalChars?: unknown; how?: unknown }; head?: unknown };
  try {
    d = JSON.parse(text);
  } catch {
    return null;
  }
  const t = d?.truncated;
  if (!t || typeof t !== "object" || typeof d.head !== "string") return null;
  const limit = typeof t.reason === "string" ? /the limit is (\d+)/.exec(t.reason)?.[1] : undefined;
  return {
    totalChars: typeof t.totalChars === "number" ? t.totalChars : null,
    limit: limit ? Number(limit) : null,
    how: typeof t.how === "string" ? t.how : null,
  };
}

export interface McpToolResult {
  isError: boolean;
  text: string;
  /** The reply's HTTP headers (the worker's poll reads `X-Synap-Fenced`); absent from a stubbed client. */
  headers?: Headers;
}

/** Extra headers for ONE call (the worker's runner stamp, a run's runner headers); the handshake never carries them. */
export interface McpCallExtras {
  headers?: Record<string, string>;
}

export interface McpCallClient {
  call(tool: string, args?: Record<string, unknown>, extras?: McpCallExtras): Promise<McpToolResult>;
}

export interface McpCallOptions {
  /** The pod's MCP endpoint, e.g. `https://pod.example/mcp`. */
  url: string;
  apiKey: string;
  clientName?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** The `data:` payload of the LAST complete SSE event, or the body itself. */
export function lastJsonPayload(body: string): string {
  if (!/^\s*(event:|data:)/m.test(body)) return body;
  const data = body
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).replace(/^ /, ""));
  return data.length ? data[data.length - 1] : "";
}

export function createMcpClient(opts: McpCallOptions): McpCallClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  let sessionId: string | undefined;
  let initialized = false;
  let nextId = 1;

  const post = async (message: Record<string, unknown>, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = {
      ...clientHeader("synap-worker"),
      ...extra,
      Authorization: `Bearer ${opts.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const res = await doFetch(opts.url, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const minted = res.headers.get("mcp-session-id");
    if (minted) sessionId = minted;
    const body = await res.text();
    return { status: res.status, body, headers: res.headers };
  };

  const initialize = async () => {
    sessionId = undefined;
    const { status, body } = await post({
      jsonrpc: "2.0",
      id: nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: opts.clientName ?? "synap-cli", version: "1" },
      },
    });
    if (status < 200 || status >= 300) {
      throw new Error(`MCP initialize failed (HTTP ${status}): ${body.slice(0, 200)}`);
    }
    // Notifications get no reply; a failure here is not fatal to the session.
    await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }).catch(() => undefined);
    initialized = true;
  };

  const callOnce = async (tool: string, args: Record<string, unknown>, extra?: Record<string, string>) => {
    if (!initialized) await initialize();
    return post(
      {
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name: tool, arguments: args },
      },
      extra
    );
  };

  return {
    async call(tool, args = {}, extras = {}) {
      let { status, body, headers } = await callOnce(tool, args, extras.headers);
      if (status === 404 || status === 400) {
        // The pod forgot the session (restart, expiry): one fresh handshake.
        initialized = false;
        ({ status, body, headers } = await callOnce(tool, args, extras.headers));
      }
      if (status < 200 || status >= 300) {
        throw new Error(`MCP ${tool} failed (HTTP ${status}): ${body.slice(0, 300)}`);
      }
      const payload = lastJsonPayload(body);
      let msg: { error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> } };
      try {
        msg = JSON.parse(payload);
      } catch {
        throw new Error(`MCP ${tool} returned an unreadable reply: ${payload.slice(0, 200)}`);
      }
      if (msg.error) throw new Error(`MCP ${tool} error: ${msg.error.message ?? JSON.stringify(msg.error)}`);
      const text = (msg.result?.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("");
      const isError = Boolean(msg.result?.isError);
      const capped = isError ? null : readCapEnvelope(text);
      if (capped) throw new McpReplyCappedError(tool, capped.totalChars, capped.limit, capped.how, headers);
      return { isError, text, headers };
    },
  };
}
