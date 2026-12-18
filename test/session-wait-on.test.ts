/**
 * `synap session wait-on <ref>` (plan c9b5b7ac D7a): the retired `synap wait`
 * held a process open on a devbox job, a PR or a run. The pod's own door does
 * it instead: the session pauses with a hold on the fact and `wake: true`, and
 * the pod wakes its holder when the fact moves. Pinned here: the wire body
 * the Hub's session door receives, and that a ref it does not take never
 * reaches the pod.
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
  it("pauses the named session on the PR with wake: true, through the session door", async () => {
    const { sessionWaitOn } = await import("../src/commands/sessions.js");
    await sessionWaitOn("pr:synap-core/backend#2157", "sess-1", { to: "settles", json: true });
    expect(hubPatch).toHaveBeenCalledTimes(1);
    const [path, body] = hubPatch.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(path).toBe("/focus-sessions/sess-1");
    expect(body).toEqual({
      status: "paused",
      hold: {
        on: "external",
        ref: "pr:synap-core/backend#2157",
        reason: "waits for pr:synap-core/backend#2157 (settles)",
        until: { moves: "pr:synap-core/backend#2157", to: "settles" },
        wake: true,
      },
    });
  });

  it("with no id, the session attached to this terminal; main and a devbox job are taken too", async () => {
    const { sessionWaitOn, waitOnBody } = await import("../src/commands/sessions.js");
    await sessionWaitOn("job:w7-regen", undefined, { json: true });
    const [path, body] = hubPatch.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(path).toBe("/focus-sessions/sess-active");
    expect(body.hold).toMatchObject({ until: { moves: "job:w7-regen" }, wake: true });
    expect((body.hold as { until: object }).until).not.toHaveProperty("to");
    expect(waitOnBody("main:synap-core/backend").hold).toMatchObject({ until: { moves: "main:synap-core/backend" } });
  });

  it("a ref that is none of pr:, main: or job: is refused before anything reaches the pod", async () => {
    const { waitOnBody } = await import("../src/commands/sessions.js");
    for (const bad of ["backend#12", "pr:backend#12", "main:", "job:", "entity:abc", "job:w7; rm -rf ~"]) {
      expect(() => waitOnBody(bad), bad).toThrow(/is not pr:<owner\/name>#<n>, main:<owner\/name> or job:<devbox job name>/);
    }
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const { sessionWaitOn } = await import("../src/commands/sessions.js");
    await expect(sessionWaitOn("backend#12", "sess-1", {})).rejects.toThrow("exit");
    expect(hubPatch).not.toHaveBeenCalled();
    exit.mockRestore();
  });
});
