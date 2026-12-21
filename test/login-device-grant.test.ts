/**
 * `synap login` is the public client `synap-cli` of the CP's ONE RFC 8628
 * device grant (K2, founder 19 Dec 2026): it starts at
 * `POST /oauth/device/authorize`, shows the landing link by `request_id` and
 * the code, polls `POST /oauth/token`, and stores the session the CP issues.
 * Before: it ran a twin flow (`POST /auth/cli-request` + a GET poll with a
 * Bearer poll secret), which the CP now keeps only as an alias.
 *
 * A control plane from before the merge refuses the client
 * (`unauthorized_client`): the CLI falls back to the old flow for one minor
 * version. Driven through the real `login()`, the CP stubbed at `fetch`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/approval-poll.js", async (orig) => {
  const real = await orig<typeof import("../src/lib/approval-poll.js")>();
  return {
    pollForApproval: (o: Parameters<typeof real.pollForApproval>[0]) =>
      real.pollForApproval({ ...o, intervalMs: 1, nextIntervalMs: () => 1 }),
  };
});

const { login, getStoredToken, CP_URL, CLI_OAUTH_CLIENT_ID } = await import("../src/lib/auth.js");

interface Hit {
  method: string;
  path: string;
  body: unknown;
}
let hits: Hit[] = [];
let printed: string[] = [];
let authorizeAnswer: { status: number; body: unknown };
let tokenAnswers: Array<{ status: number; body: unknown }>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  hits = [];
  printed = [];
  fs.rmSync(path.join(os.homedir(), ".synap"), { recursive: true, force: true });
  authorizeAnswer = {
    status: 200,
    body: {
      device_code: "dc-secret",
      user_code: "ABCD-EFGH",
      request_id: "11111111-2222-3333-4444-555555555555",
      verification_uri: "https://dashboard.example/device",
      expires_in: 900,
      interval: 5,
    },
  };
  tokenAnswers = [
    { status: 400, body: { error: "authorization_pending" } },
    {
      status: 200,
      body: {
        access_token: "cli-session-token",
        token_type: "Bearer",
        expires_in: 604800,
        scope: "",
        synap: {
          email: "me@example.com",
          user_id: "u-1",
          expires_at: "2027-01-01T00:00:00.000Z",
          pod_id: "pod-1",
          pod_url: "https://pod-1.example",
        },
      },
    },
  ];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    printed.push(a.join(" "));
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      hits.push({ method: init?.method ?? "GET", path: url.pathname, body });
      if (url.pathname === "/oauth/device/authorize") {
        return json(authorizeAnswer.status, authorizeAnswer.body);
      }
      if (url.pathname === "/oauth/token") {
        // Each answer once, the last one for every poll after it.
        const answer = tokenAnswers.length > 1 ? tokenAnswers.shift()! : tokenAnswers[0];
        return json(answer.status, answer.body);
      }
      if (url.pathname === "/auth/cli-request") {
        return json(200, {
          requestId: "99999999-2222-3333-4444-555555555555",
          pollSecret: "legacy-secret",
          userCode: "WXYZ-2345",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (url.pathname.startsWith("/auth/cli-request/")) {
        return json(200, {
          status: "approved",
          token: "legacy-session",
          email: "me@example.com",
          userId: "u-1",
          expiresAt: "2027-01-01T00:00:00.000Z",
        });
      }
      return json(404, { error: "not found" });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("synap login: the CP device grant, as the public client synap-cli", () => {
  it("starts the RFC 8628 grant, shows the landing link by request_id, polls the token endpoint, stores the session", async () => {
    const creds = await login();

    expect(hits[0]).toEqual({
      method: "POST",
      path: "/oauth/device/authorize",
      body: { client_id: "synap-cli" },
    });
    expect(CLI_OAUTH_CLIENT_ID).toBe("synap-cli");
    // The link names the request, never the code: the person types the code.
    const shown = printed.join("\n");
    expect(shown).toContain("/cli?request=11111111-2222-3333-4444-555555555555");
    expect(shown).toContain("Code: ABCD-EFGH");
    expect(shown).not.toContain("request=ABCD-EFGH");

    const polls = hits.filter((h) => h.path === "/oauth/token");
    expect(polls.length).toBeGreaterThanOrEqual(2);
    for (const p of polls) {
      expect(p).toMatchObject({
        method: "POST",
        body: {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: "dc-secret",
          client_id: "synap-cli",
        },
      });
    }
    // The old twin flow is never touched against a CP that has the grant.
    expect(hits.some((h) => h.path.startsWith("/auth/cli-request"))).toBe(false);

    const want = {
      token: "cli-session-token",
      email: "me@example.com",
      userId: "u-1",
      expiresAt: "2027-01-01T00:00:00.000Z",
      podId: "pod-1",
      podUrl: "https://pod-1.example",
    };
    expect(creds).toEqual(want);
    expect(getStoredToken()).toEqual(want);
    const mode = fs.statSync(path.join(os.homedir(), ".synap", "credentials.json")).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(CP_URL).toMatch(/^https?:\/\//);
  });

  it("a denied sign-in stores nothing", async () => {
    tokenAnswers = [{ status: 400, body: { error: "access_denied" } }];
    expect(await login()).toBeNull();
    expect(getStoredToken()).toBeNull();
  });

  it("a control plane from before the merge (unauthorized_client) gets the old flow", async () => {
    authorizeAnswer = { status: 400, body: { error: "unauthorized_client" } };
    const creds = await login();
    expect(hits.map((h) => h.path)).toContain("/auth/cli-request");
    expect(creds).toMatchObject({ token: "legacy-session", email: "me@example.com" });
  });
});
