/**
 * `registerClaudeCodeMcp` against a mocked `claude` binary. Rows where a looser
 * registration disagrees: `-e` is variadic in Claude Code's CLI, so the server
 * name must precede it (else `use-bridge` removes the entry and the add dies
 * with "Invalid environment variable format"); and when the add fails, the
 * hand-registration hint must match the transport being registered, never leak
 * the key, and say the server may now be unregistered.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  execFileSync: exec,
}));

import { registerClaudeCodeMcp } from "./targets.js";
import { log } from "../utils/logger.js";

const KEY = "synap_test_key_0123456789";
const URL = "https://pod.example.test/mcp";
let home: string;

function useTransport(transport: "http" | "bridge"): void {
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({ env: transport === "bridge" ? { SYNAP_MCP_TRANSPORT: "bridge" } : {} })
  );
}

function addCall(): string[] {
  const call = exec.mock.calls.find((c) => c[1][1] === "add");
  if (!call) throw new Error("no `claude mcp add` call");
  return call[1] as string[];
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "synap-reg-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.spyOn(log, "dim").mockImplementation(() => {});
  vi.spyOn(log, "success").mockImplementation(() => {});
  exec.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("registerClaudeCodeMcp", () => {
  it("bridge add puts the server name before the variadic -e", () => {
    useTransport("bridge");
    registerClaudeCodeMcp(URL, KEY, "synap-test");
    const args = addCall();
    expect(args.indexOf("synap-test")).toBeLessThan(args.indexOf("-e"));
    expect(args[args.indexOf("-e") + 1]).toBe(`SYNAP_MCP_API_KEY_FILE=${path.join(home, ".synap", "mcp-keys", "synap-test.key")}`);
    expect(args.indexOf("--")).toBeGreaterThan(args.indexOf("-e"));
  });

  // Finding 27c553bf: a key in argv is printed by any `ps` / `pgrep -fl`.
  it("bridge add never puts the key in a command line: it goes to a 0600 file", () => {
    useTransport("bridge");
    registerClaudeCodeMcp(URL, KEY, "synap-test");
    expect(exec).toHaveBeenCalled();
    for (const [, argv] of exec.mock.calls) for (const a of argv as string[]) expect(a).not.toContain(KEY);
    const file = path.join(home, ".synap", "mcp-keys", "synap-test.key");
    expect(fs.readFileSync(file, "utf8").trim()).toBe(KEY);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("bridge add names the installed bin, not the checkout it may resolve to", () => {
    useTransport("bridge");
    const entry = path.join(home, "prefix", "lib", "node_modules", "@synap-core", "cli", "dist", "index.js");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "");
    const bin = path.join(home, "prefix", "bin", "synap");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.symlinkSync("../lib/node_modules/@synap-core/cli/dist/index.js", bin);
    const argv1 = process.argv[1];
    process.argv[1] = bin;
    try {
      registerClaudeCodeMcp(URL, KEY, "synap-test");
    } finally {
      process.argv[1] = argv1;
    }
    const args = addCall();
    expect(args.slice(args.indexOf("--") + 1)).toEqual([process.execPath, bin, "mcp", "bridge", "--url", URL]);
  });

  it("a failed bridge add prints the stdio form, not http, and never the key", () => {
    useTransport("bridge");
    exec.mockImplementation((_bin: string, args: string[]) => {
      if (args[1] === "add") throw new Error("boom");
    });
    registerClaudeCodeMcp(URL, KEY, "synap-test");
    const printed = vi.mocked(log.dim).mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toContain("claude mcp add --scope user synap-test -e SYNAP_MCP_API_KEY_FILE=");
    expect(printed).not.toContain("--transport http");
    expect(printed).toContain("UNREGISTERED");
    expect(printed).not.toContain(KEY);
  });

  it("a failed http add still prints the http form", () => {
    useTransport("http");
    exec.mockImplementation((_bin: string, args: string[]) => {
      if (args[1] === "add") throw new Error("boom");
    });
    registerClaudeCodeMcp(URL, KEY, "synap-test");
    const printed = vi.mocked(log.dim).mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toContain("--transport http synap-test");
    expect(printed).not.toContain(KEY);
  });
});
