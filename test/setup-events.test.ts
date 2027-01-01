/**
 * `synap login --events` and `synap init --events`: run by a program, with no
 * terminal. The real CLI in a child process, against a fake pod and a fake
 * control plane on loopback, with a throwaway HOME. Never installs the waker.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(__dirname, "..");
/** Every value nobody but the CLI may see carries this mark. */
const SECRET = "FAKE-SECRET";

let server: http.Server;
let base: string;
let home: string;
let hits: string[] = [];
let podToken: Array<{ status: number; body: unknown }>;
let accountState: { status: number; body: unknown };

const GRANT = {
  access_token: `${SECRET}-computer`,
  computer: { id: "c1", name: "testmac", apiKey: `${SECRET}-computer`, keyId: "k1", expiresAt: null },
  agents: [{ agentType: "codex", agentUserId: "a1", name: "codex", displayName: "Codex", apiKey: `${SECRET}-agent`, keyId: "k2", expiresAt: null }],
};
const PODS = [{ id: "p1", name: "ada-1a2b", status: "active", origin: "https://ada.example", role: "owner", state: "ready", desktopConnectUrl: "synap://connect" }];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    hits.push(`${req.method} ${url}`);
    const say = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const code = { device_code: `${SECRET}-device`, user_code: "ABCD-EFGH", expires_in: 60, interval: 0.05 };
    if (url === "/api/hub/setup/device/token") {
      const a = podToken.length > 1 ? podToken.shift()! : podToken[0]!;
      return say(a.status, a.body);
    }
    if (url === "/api/hub/setup/device") return say(200, { ...code, verification_uri: `${base}/device`, verification_uri_complete: `${base}/device?code=ABCD-EFGH` });
    if (url === "/oauth/device/authorize") return say(200, { ...code, request_id: "11111111-2222-3333-4444-555555555555" });
    if (url === "/oauth/token") return say(200, { access_token: `${SECRET}-account`, synap: { email: "me@example.com", user_id: "u1", expires_at: "2099-01-01T00:00:00.000Z" } });
    if (url === "/me/account-state") return say(accountState.status, accountState.body);
    if (url === "/health") return say(200, { status: "ok" });
    say(404, { error: "no such door" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "synap-events-"));
  hits = [];
  podToken = [{ status: 400, body: { error: "authorization_pending" } }, { status: 200, body: GRANT }];
  accountState = { status: 200, body: { state: "ready", pod: PODS[0], pods: PODS } };
  return () => fs.rmSync(home, { recursive: true, force: true });
});

function run(args: string[]): Promise<{ code: number | null; events: Array<Record<string, unknown>>; all: string }> {
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SYNAP_")));
    const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "src/index.ts"), ...args], {
      cwd: ROOT,
      env: { ...env, HOME: home, USERPROFILE: home, CODEX_HOME: "", NO_COLOR: "1", PATH: "/usr/bin:/bin", SYNAP_CP_URL: base, SYNAP_LANDING_URL: "https://landing.example" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      // Every line of stdout is an event: one that is not fails here.
      const events = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      resolve({ code, events, all: out + err });
    });
  });
}
const names = (events: Array<Record<string, unknown>>) => events.map((e) => e.event);

describe("synap init --events", () => {
  const init = () => run(["init", "--events", "--no-waker", "--pod-url", base, "--agents", "codex"]);

  it("shows the code, waits for the browser, connects, and ends", async () => {
    const r = await init();
    expect(names(r.events)).toEqual(["code", "approved", "done"]);
    expect(r.events[0]).toMatchObject({ for: "computer", userCode: "ABCD-EFGH", url: `${base}/device?code=ABCD-EFGH` });
    expect(Date.parse(String(r.events[0]!.expiresAt))).toBeGreaterThan(Date.now());
    expect(r.events[1]).toEqual({ event: "approved", computer: "testmac", agents: ["codex"] });
    expect(r.events[2]).toMatchObject({ podUrl: base });
    // The keys went where the CLI keeps them, and nowhere a program reads.
    expect(fs.readFileSync(path.join(home, ".synap", "config.json"), "utf8")).toContain(`${SECRET}-computer`);
    expect(r.all).not.toContain(SECRET);
  }, 60_000);

  it("a refusal ends it in the person's words, with the exit code", async () => {
    podToken = [{ status: 400, body: { error: "access_denied" } }];
    const r = await init();
    expect(names(r.events)).toEqual(["code", "failed"]);
    expect(r.events[1]!.line).toMatch(/^Denied on /);
    expect(r.code).toBe(5);
    expect(r.all).not.toContain(SECRET);
  }, 60_000);

  it("without it, a run with no terminal still never asks the pod", async () => {
    const r = await run(["init", "--json", "--no-waker", "--pod-url", base, "--agents", "codex"]);
    expect(r.code).toBe(5);
    expect(hits.some((h) => h.includes("/setup/device"))).toBe(false);
  }, 60_000);
});

describe("synap login --events", () => {
  it("shows the code, then says who signed in and where the account stands", async () => {
    const r = await run(["login", "--events"]);
    expect(names(r.events)).toEqual(["code", "account", "done"]);
    expect(r.events[0]).toMatchObject({ for: "account", userCode: "ABCD-EFGH", url: "https://landing.example/cli?request=11111111-2222-3333-4444-555555555555" });
    expect(r.events[1]).toEqual({
      event: "account",
      email: "me@example.com",
      state: "ready",
      pods: [{ name: "ada-1a2b", url: "https://ada.example", state: "ready", role: "owner" }],
    });
    expect(r.all).not.toContain(SECRET);
    // Signing in connects no computer: that is init, and its own approval.
    expect(hits.some((h) => h.includes("/setup/device"))).toBe(false);
  }, 60_000);

  it("a failed read of the account is failed, never an account with no pod", async () => {
    accountState = { status: 503, body: { error: "down" } };
    const r = await run(["login", "--events"]);
    expect(names(r.events)).toEqual(["code", "failed"]);
    expect(r.events[1]!.line).toContain("503");
    expect(r.code).toBe(1);
  }, 60_000);
});
