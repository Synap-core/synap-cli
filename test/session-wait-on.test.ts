/**
 * `synap session wait-on <ref>` (plan c9b5b7ac D7a): the retired `synap wait`
 * held a process open on a devbox job, a PR or a run. The pod's own door does
 * it instead: the session pauses with a hold on the fact and `wake: true`, and
 * the pod wakes its holder when the fact moves. Pinned here: the wire body
 * the Hub's session door receives (the pod judges the ref).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const hubPatch = vi.fn(async () => ({ id: "sess-1", status: "paused" }));
const resolveActiveSessionId = vi.fn((): string | undefined => "sess-active");

vi.mock("../src/lib/hub-client.js", () => ({
  hubPatch,
  hubGet: vi.fn(),
  hubPost: vi.fn(),
  attachActiveSessionId: vi.fn(),
  detachActiveSessionId: vi.fn(),
  resolveActiveSessionId,
  resolveHubConfig: vi.fn(async () => ({ podUrl: "http://127.0.0.1:1", apiKey: "agent-key" })),
  renderHubError: vi.fn(),
  HubError: class extends Error {},
}));

beforeEach(() => {
  hubPatch.mockClear();
  resolveActiveSessionId.mockClear();
});

describe("session wait-on: a pause the pod wakes, never a process that waits", () => {
  it("pauses the named session on the PR with wake: true, only from active, through the session door", async () => {
    const { sessionWaitOn } = await import("../src/commands/sessions.js");
    await sessionWaitOn("pr:synap-core/backend#2157", "sess-1", { to: "settles", json: true });
    expect(hubPatch).toHaveBeenCalledTimes(1);
    const [path, body] = hubPatch.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(path).toBe("/focus-sessions/sess-1");
    expect(body).toEqual({
      status: "paused",
      expectedStatus: "active",
      hold: {
        on: "external",
        ref: "pr:synap-core/backend#2157",
        reason: "waits for pr:synap-core/backend#2157 (settles)",
        until: { moves: "pr:synap-core/backend#2157", to: "settles" },
        wake: true,
      },
    });
  });

  it("with no id, the session attached to this terminal; the ref is the pod's to judge, sent as given", async () => {
    const { sessionWaitOn } = await import("../src/commands/sessions.js");
    await sessionWaitOn("job:w7-regen", undefined, { json: true });
    const [path, body] = hubPatch.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(path).toBe("/focus-sessions/sess-active");
    expect(body.hold).toMatchObject({ ref: "job:w7-regen", until: { moves: "job:w7-regen" }, wake: true });
    expect((body.hold as { until: object }).until).not.toHaveProperty("to");
  });

  it("is the same builder `synap ship` holds a PR with", async () => {
    const { waitOnHoldBody } = await import("../src/lib/ship/plan.js");
    const { sessionWaitOn } = await import("../src/commands/sessions.js");
    await sessionWaitOn("main:synap-core/backend", "sess-1", { reason: "r", json: true });
    const [, body] = hubPatch.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(body).toEqual(waitOnHoldBody("main:synap-core/backend", { reason: "r", expectedStatus: "active" }));
  });

  it("no session given and none attached: said, and nothing reaches the pod", async () => {
    resolveActiveSessionId.mockReturnValueOnce(undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const { sessionWaitOn } = await import("../src/commands/sessions.js");
    await expect(sessionWaitOn("job:w7", undefined, {})).rejects.toThrow("exit");
    expect(hubPatch).not.toHaveBeenCalled();
    exit.mockRestore();
  });
});
