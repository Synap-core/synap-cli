import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `synap observe` and `synap capture` push with a stable idempotency key
 * (decision E7 of the durable-events plan 0cd0e3bc: send with a stable key).
 * The pod's Hub doors replay their first 2xx for the same `Idempotency-Key`
 * and body, so the same item sent again is one row, not two. Before, both
 * pushed with no key. Driven through the real commands and the real
 * `hubPost`, with the network captured at `fetch`.
 */

const POD = "https://pod.test";
const cfg = { podUrl: POD, apiKey: "k", userId: "cli" };

vi.mock("../src/lib/hub-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/hub-client.js")>()),
  resolveHubConfig: async () => cfg,
  resolveUserId: async () => "user-1",
}));
vi.mock("../src/lib/capture-lane.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/capture-lane.js")>()),
  reportWrite: async () => {},
  resolveWorkspaceName: async () => "Work",
}));

import { observeWrite } from "../src/commands/observe.js";
import { captureKnowledge } from "../src/commands/knowledge.js";

type Sent = { url: string; key: string | null };
let sent: Sent[];

beforeEach(() => {
  sent = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    sent.push({ url: String(input), key: headers.get("Idempotency-Key") });
    // The smart-capture structurer proposes one entity per text it is given.
    const body = String(input).endsWith("/capture/structure")
      ? {
          proposals: [
            { profileSlug: "note", title: JSON.parse(String(init.body)).text },
          ],
          relations: [],
        }
      : { id: "e1", status: "created" };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const writes = () => sent.filter((s) => s.url.startsWith(`${POD}/api/hub/`));

describe("synap observe", () => {
  it("sends an Idempotency-Key, the same for the same observation", async () => {
    await observeWrite("Prefers async updates", { category: "preferences" });
    await observeWrite("Prefers async updates", { category: "preferences" });
    await observeWrite("Works late on Fridays", { category: "habits" });
    const [a, b, c] = writes();
    expect(a!.url).toBe(`${POD}/api/hub/entities`);
    expect(a!.key).toMatch(/^synap-cli:observe:[0-9a-f]{40}$/);
    expect(b!.key).toBe(a!.key);
    expect(c!.key).not.toBe(a!.key);
  });
});

describe("synap capture (typed)", () => {
  const opts = {
    type: "gotcha",
    claim: "pg-boss runs on its own pool, never in the caller's transaction",
    workspace: "ws-1",
    json: true,
  };

  it("sends an Idempotency-Key, the same for the same item", async () => {
    await captureKnowledge({ ...opts } as never);
    await captureKnowledge({ ...opts } as never);
    await captureKnowledge({ ...opts, claim: "another claim entirely" } as never);
    const posts = writes().filter((s) => s.url === `${POD}/api/hub/entities`);
    expect(posts).toHaveLength(3);
    expect(posts[0]!.key).toMatch(/^synap-cli:capture:[0-9a-f]{40}$/);
    expect(posts[1]!.key).toBe(posts[0]!.key);
    expect(posts[2]!.key).not.toBe(posts[0]!.key);
  });

  it("sends one on the pod-wide lane too", async () => {
    await captureKnowledge({ ...opts, workspace: undefined, podWide: true } as never);
    const post = writes().find((s) => s.url === `${POD}/api/hub/knowledge`);
    expect(post?.key).toMatch(/^synap-cli:capture-global:[0-9a-f]{40}$/);
  });
});

describe("synap capture (smart)", () => {
  const opts = { workspace: "ws-1", json: true, yes: true };

  it("executes the accepted capture with an Idempotency-Key, the same for the same capture", async () => {
    await captureKnowledge({ ...opts, text: "Call Alice about the lease" } as never);
    await captureKnowledge({ ...opts, text: "Call Alice about the lease" } as never);
    await captureKnowledge({ ...opts, text: "Renew the domain" } as never);
    const executes = writes().filter((s) => s.url === `${POD}/api/hub/capture/execute`);
    expect(executes).toHaveLength(3);
    expect(executes[0]!.key).toMatch(/^synap-cli:capture-execute:[0-9a-f]{40}$/);
    expect(executes[1]!.key).toBe(executes[0]!.key);
    expect(executes[2]!.key).not.toBe(executes[0]!.key);
  });
});
