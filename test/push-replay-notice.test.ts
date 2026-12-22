import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A push the pod answers from its idempotency store (`X-Idempotent-Replay:
 * true`) is "already sent; replayed the first answer", never "created". The
 * pod's store is best effort (in memory, LRU, lost on restart), so a command
 * must not claim it filed something it only had replayed.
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
  resolveWorkspaceName: async () => "Work",
}));

import { hubPost, wasReplayed } from "../src/lib/hub-client.js";
import { captureKnowledge } from "../src/commands/knowledge.js";
import { observeWrite } from "../src/commands/observe.js";

let replay: boolean;
let out: string[];

beforeEach(() => {
  replay = false;
  out = [];
  const grab = (...a: unknown[]) => void out.push(a.join(" "));
  vi.spyOn(console, "log").mockImplementation(grab);
  vi.spyOn(console, "error").mockImplementation(grab);
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const body = String(input).endsWith("/capture/structure")
      ? {
          proposals: [{ profileSlug: "note", title: JSON.parse(String(init.body)).text }],
          relations: [],
        }
      : { id: "e1", status: "created", entitiesCreated: 1 };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(replay ? { "X-Idempotent-Replay": "true" } : {}),
      },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const text = () => out.join("\n");

describe("hubPost", () => {
  it("marks an answer the pod replayed, and only that", async () => {
    const first = await hubPost("/entities", { a: 1 }, cfg, undefined, { idempotencyKey: "k" });
    expect(wasReplayed(first)).toBe(false);
    replay = true;
    const again = await hubPost("/entities", { a: 1 }, cfg, undefined, { idempotencyKey: "k" });
    expect(wasReplayed(again)).toBe(true);
  });
});

describe("a replayed push says so", () => {
  it("observe: never prints the success line for a replay", async () => {
    replay = true;
    await observeWrite("Prefers async updates", { category: "preferences" });
    expect(text()).toContain("already sent; replayed the first answer");
  });

  it("typed capture: says already sent, not created", async () => {
    replay = true;
    await captureKnowledge({ type: "gotcha", claim: "a claim", workspace: "ws-1" } as never);
    expect(text()).toContain("already sent; replayed the first answer");
  });

  it("typed capture --json: replayed true", async () => {
    replay = true;
    await captureKnowledge({ type: "gotcha", claim: "a claim", workspace: "ws-1", json: true } as never);
    expect(JSON.parse(text()).replayed).toBe(true);
  });

  it("smart capture: never says 'created' for a replay", async () => {
    replay = true;
    await captureKnowledge({ workspace: "ws-1", yes: true, text: "Call Alice" } as never);
    expect(text()).toContain("already sent; replayed the first answer");
    expect(text()).not.toMatch(/created\./);
  });

  it("a first answer is still reported as created", async () => {
    await captureKnowledge({ workspace: "ws-1", yes: true, text: "Call Alice" } as never);
    expect(text()).toMatch(/created\./);
    expect(text()).not.toContain("already sent");
  });
});
