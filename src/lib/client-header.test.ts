/**
 * Every call names its client program (`X-Synap-Client: <name>/<version>`), so
 * the pod's usage telemetry can tell the CLI, its stdio MCP bridge and the
 * synap-bridge mod apart on one key and one conversation.
 *
 * Driven through the real doors: `hubGet` (every Hub call goes through
 * `sessionHeaders`), the real bridge pump, and the `synap mcp bridge` command.
 */
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({
  opts: undefined as undefined | { headers?: Record<string, string> | (() => Record<string, string>) },
}));
/** The headers the command handed the bridge, as its next request would send them. */
const handedHeaders = () => {
  const h = captured.opts?.headers;
  return typeof h === "function" ? h() : h;
};
vi.mock("./mcp-bridge.js", async (orig) => {
  const real = await orig<typeof import("./mcp-bridge.js")>();
  return {
    ...real,
    runMcpBridge: vi.fn(async (opts: { headers?: Record<string, string> | (() => Record<string, string>) }) => {
      captured.opts = opts;
    }),
  };
});

import { hubGet } from "./hub-client.js";
import { mcpBridgeHeaders, CLIENT_HEADER, RUNNER_HEADER, claudeCodeProcess, clientHeader } from "./conversation-headers.js";
import { mcpBridge } from "../commands/mcp.js";
import { createMcpClient } from "./mcp-call.js";
import { fetchWakeList } from "../commands/waker.js";
import { runMcpConfig, RUN_MCP_SERVER } from "../commands/worker-run-report.js";
import { pollForApproval } from "./approval-poll.js";
import { createHostHub } from "./host/wire.js";

const VERSION = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("X-Synap-Client", () => {
  it("the host runner's lease sends synap-host/<version>", async () => {
    const seen: Record<string, string>[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      seen.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify({ job: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await createHostHub({ podUrl: "https://pod.example", apiKey: "k" }, fetchImpl as never).lease();
    expect(seen).toHaveLength(1);
    expect(seen[0]![CLIENT_HEADER]).toBe(`synap-host/${VERSION}`);
  });

  it("names the package version; an unusable version says unknown", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(clientHeader("synap-cli")).toEqual({ [CLIENT_HEADER]: `synap-cli/${VERSION}` });
    expect(clientHeader("synap-cli", "1 2")).toEqual({ [CLIENT_HEADER]: "synap-cli/unknown" });
  });

  it("every Hub call sends synap-cli/<version>", async () => {
    const seen: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        seen.push(init.headers as Record<string, string>);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })
    );
    await hubGet("/workspaces", {}, { podUrl: "https://pod.example", apiKey: "k" } as never);
    expect(seen).toHaveLength(1);
    expect(seen[0]![CLIENT_HEADER]).toBe(`synap-cli/${VERSION}`);
    // The worker's served stamp is the worker poll's alone: an ordinary command never claims it.
    expect(seen[0]![RUNNER_HEADER]).toBeUndefined();
  });

  it("the stdio MCP bridge sends synap-cli-mcp/<version> on every request", async () => {
    const { runMcpBridge } = await vi.importActual<typeof import("./mcp-bridge.js")>("./mcp-bridge.js");
    const input = new PassThrough();
    const output = new PassThrough();
    const sent: Record<string, string>[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      sent.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: sent.length, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const done = runMcpBridge({
      url: "https://pod/mcp",
      apiKey: "k",
      headers: mcpBridgeHeaders(undefined, "/x"),
      input,
      output,
      fetchImpl,
      log: () => {},
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    input.end();
    await done;
    expect(sent.length).toBe(2);
    for (const h of sent) expect(h[CLIENT_HEADER]).toBe(`synap-cli-mcp/${VERSION}`);
    for (const h of sent) expect(h[RUNNER_HEADER]).toBeUndefined();
  });

  it("`synap mcp bridge` hands the bridge those headers", async () => {
    vi.stubEnv("SYNAP_HUB_API_KEY", "k");
    await mcpBridge({ url: "https://pod/mcp" });
    expect(handedHeaders()?.[CLIENT_HEADER]).toBe(`synap-cli-mcp/${VERSION}`);
    expect(handedHeaders()?.["X-Synap-Conversation"]).toBeTruthy();
  });

  it("`synap mcp bridge` inside Claude Code names its parent process (plan C2); outside it names none", async () => {
    vi.stubEnv("SYNAP_HUB_API_KEY", "k");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "8c34a72b-b1c1-4c37-9c1f-02920b69ccb2");
    await mcpBridge({ url: "https://pod/mcp" });
    const sent = handedHeaders()?.["X-Synap-Process"];
    // This runner's own parent stands for Claude Code; a host without ps sends none.
    if (sent !== undefined) expect(sent).toMatch(new RegExp(`^[A-Za-z0-9._-]+:${process.ppid}:\\d{13}$`));
    else expect(claudeCodeProcess()).toBeUndefined();
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
    await mcpBridge({ url: "https://pod/mcp" });
    expect(handedHeaders()?.["X-Synap-Process"]).toBeUndefined();
  });

  // The senders that used to name no client (finding 53cace30): 71% of pod calls were unlabelled.
  it("`synap worker`'s MCP calls (handshake included) send synap-worker/<version>", async () => {
    const sent: Record<string, string>[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      sent.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: sent.length, result: { content: [{ type: "text", text: "{}" }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await createMcpClient({ url: "https://pod/mcp", apiKey: "k", fetchImpl }).call("synap_orient", {});
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const h of sent) expect(h[CLIENT_HEADER]).toBe(`synap-worker/${VERSION}`);
  });

  it("`synap waker`'s poll sends synap-waker/<version>", async () => {
    const sent: Record<string, string>[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      sent.push(init.headers as Record<string, string>);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await fetchWakeList("https://pod", "k", fetchImpl).catch(() => undefined);
    expect(sent[0]![CLIENT_HEADER]).toBe(`synap-waker/${VERSION}`);
  });

  it("the headless run's `claude --mcp-config` carries synap-worker/<version>", () => {
    const cfg = runMcpConfig("https://pod", "k") as { mcpServers: Record<string, { headers: Record<string, string> }> };
    expect(cfg.mcpServers[RUN_MCP_SERVER]!.headers[CLIENT_HEADER]).toBe(`synap-worker/${VERSION}`);
  });

  it("every approval poll sends synap-cli/<version>, and a caller's own headers still ride", async () => {
    const sent: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: RequestInit) => {
        sent.push(init.headers as Record<string, string>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );
    await pollForApproval({
      url: "https://pod/x",
      intervalMs: 1,
      headers: { Authorization: "Bearer k" },
      isApproved: () => true,
      isRejected: () => false,
      onApproved: () => 1,
    });
    expect(sent[0]![CLIENT_HEADER]).toBe(`synap-cli/${VERSION}`);
    expect(sent[0]!.Authorization).toBe("Bearer k");
  });
});
