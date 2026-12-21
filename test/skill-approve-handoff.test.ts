/**
 * The seam: `synap skill approve <id>` → pod 403 → hand-off.
 * Drives `approveSkill` through a real HubError from `hubPost`, nothing
 * hand-built downstream. Run off a terminal (vitest has no TTY), so the
 * non-interactive branch prints the link and asks nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ID = "440f4fab-7abc-4012-bce1-c01efd9ffeac";
const POD = "https://pod.example.synap.live";
const post = vi.fn();

vi.mock("../src/lib/hub-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/hub-client.js")>();
  return {
    ...actual,
    resolveHubConfig: vi.fn(async () => ({ podUrl: POD, apiKey: "k" })),
    hubPost: (...a: unknown[]) => post(...a),
  };
});

import { HubError } from "../src/lib/hub-client.js";
import { approveSkill } from "../src/commands/skill-manage.js";

const refusal = (status: number, message: string) =>
  new HubError({
    message: `Hub POST /skills/${ID}/approve failed (HTTP ${status}): ${message}`,
    status,
    rawBody: JSON.stringify({ error: message }),
    path: `/skills/${ID}/approve`,
    method: "POST",
  });

describe("approveSkill with an agent key", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    post.mockReset();
    process.exitCode = undefined;
  });

  it("hands off with the why and the link, not a red error", async () => {
    post.mockRejectedValue(refusal(403, "An agent credential cannot approve a skill — approval is the human step."));
    await approveSkill(ID, {});
    const text = out.join("\n");
    expect(text).toMatch(/needs you/);
    expect(text).toContain(`${POD}/open/${ID}`);
    expect(text).not.toMatch(/Could not approve|✗|HTTP 403/);
    expect(process.exitCode).toBe(1);
  });

  it("keeps an unrelated 403 as its own error", async () => {
    post.mockRejectedValue(refusal(403, "Forbidden: missing grant"));
    await approveSkill(ID, {});
    expect(out.join("\n")).toMatch(/Could not approve skill/);
  });
});
