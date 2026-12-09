/**
 * `synap ask` sends a space ONLY when `--workspace` is given.
 *
 * On the pod an ask's `workspaceId` is a strict FILTER: only that space's
 * records answer (report fd03bd6d-2a85-4386-838b-190ea50b438a, where a
 * Demo-scoped ask cited pod-wide private records). The command used to send
 * the ACTIVE workspace (`synap use`, a lens, SYNAP_WORKSPACE_ID) whenever
 * `--workspace` was omitted, contradicting its own help ("omit for pod-wide"):
 * under the strict filter that would hide pod-wide runbooks, remembered facts
 * and every other space from each agent's recall. Pinned on the WIRE.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const ACTIVE = "808939d1-86b3-4c52-a153-ae06ece2c54e";
const DEMO = "4be49099-71b4-4184-b8ec-1b422c605432";

const hubPost = vi.fn(
  async (_path: string, _body: Record<string, unknown>, _cfg?: unknown) => ({
    answer: "ok",
    sources: [],
  })
);

vi.mock("../src/lib/hub-client.js", () => ({
  hubPost,
  hubGet: vi.fn(async () => ({})),
  hubPatch: vi.fn(async () => ({})),
  resolveHubConfig: vi.fn(async () => ({
    podUrl: "http://127.0.0.1:1",
    apiKey: "test-key",
    workspaceId: ACTIVE,
  })),
  resolveUserId: vi.fn(async () => "user-1"),
  renderHubError: vi.fn((e: unknown) => {
    throw e;
  }),
  resolveActiveSessionId: vi.fn(() => undefined),
  detachActiveSessionId: vi.fn(() => undefined),
  HubError: class HubError extends Error {},
}));

const load = () => import("../src/commands/data.js");

beforeEach(() => {
  hubPost.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const sentBody = () => hubPost.mock.calls[0]?.[1];

describe("synap ask — the space filter", () => {
  it("omitted --workspace: no workspaceId, even with an active workspace", async () => {
    const { askKnowledge } = await load();
    await askKnowledge("what did we decide", { json: true });
    expect(hubPost.mock.calls[0]?.[0]).toBe("/knowledge/answer");
    expect(sentBody()).not.toHaveProperty("workspaceId");
  });

  it("--workspace <id>: that id is sent", async () => {
    const { askKnowledge } = await load();
    await askKnowledge("what did we decide", { json: true, workspace: DEMO });
    expect(sentBody()).toMatchObject({ workspaceId: DEMO });
  });

  it("--raw omitted --workspace: no workspaceId on the search door either", async () => {
    const { askKnowledge } = await load();
    await askKnowledge("what did we decide", { json: true, raw: true });
    expect(hubPost.mock.calls[0]?.[0]).toBe("/knowledge/search");
    expect(sentBody()).not.toHaveProperty("workspaceId");
  });
});
