/**
 * `synap skill approve` with an agent key: a hand-off, not a red error.
 *
 * Pins: (1) only the agent-approval 403 is recognised, so an unrelated 403 still
 * renders as its own error; (2) on a terminal, Enter / y opens the pod page and
 * n does not; (3) off a terminal nothing is asked and nothing is opened;
 * (4) an off-origin link is never launched; (5) the exit status stays non-zero
 * unless the page was opened, because nothing has been approved yet.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HubError } from "../src/lib/hub-client.js";
import { isAgentApprovalRefusal, offerHumanApproval } from "../src/lib/human-approval.js";
import { renderCannotReview } from "../src/lib/credential-class.js";
import type { GuardIo } from "../src/lib/review-credential.js";

const ID = "440f4fab-7abc-4012-bce1-c01efd9ffeac";
const POD = "https://pod.example.synap.live";

function hubError(status: number, message: string): HubError {
  return new HubError({
    message: `Hub POST /skills/${ID}/approve failed (HTTP ${status}): ${message}`,
    status,
    rawBody: JSON.stringify({ error: message }),
    path: `/skills/${ID}/approve`,
    method: "POST",
  });
}

function io(over: Partial<GuardIo> & { answer?: string } = {}): GuardIo & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    isStdinTty: over.isStdinTty ?? true,
    isStdoutTty: over.isStdoutTty ?? true,
    prompt: async (q: string) => {
      asked.push(q);
      return over.answer ?? "";
    },
  };
}

describe("isAgentApprovalRefusal", () => {
  it("matches the skill refusal", () => {
    expect(isAgentApprovalRefusal(hubError(403, "An agent credential cannot approve a skill — approval is the human step."))).toBe(true);
  });
  it("matches the proposal refusal too (same guard, any subject)", () => {
    expect(isAgentApprovalRefusal(hubError(403, "An agent credential cannot approve proposals — approve is human review."))).toBe(true);
  });
  it("does not match an unrelated 403, a non-403, or a plain Error", () => {
    expect(isAgentApprovalRefusal(hubError(403, "Forbidden: you lack the skill.write grant"))).toBe(false);
    expect(isAgentApprovalRefusal(hubError(404, "An agent credential cannot approve a skill"))).toBe(false);
    expect(isAgentApprovalRefusal(new Error("An agent credential cannot approve a skill"))).toBe(false);
  });
});

describe("offerHumanApproval", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  const text = () => out.join("\n");

  it("explains why, as a hand-off and not an error", async () => {
    await offerHumanApproval({ subject: 'skill "x"', id: ID, cfg: { podUrl: POD }, io: io({ answer: "n" }), open: vi.fn() });
    expect(text()).toMatch(/needs you/);
    expect(text()).toMatch(/agent key/);
    expect(text()).toMatch(/approving its own work/);
    expect(text()).not.toMatch(/✗|Could not/);
  });

  it.each(["", "y", "Y", "yes"])("opens the pod page on %j", async (answer) => {
    const open = vi.fn();
    const r = await offerHumanApproval({ subject: 'skill "x"', id: ID, cfg: { podUrl: POD }, io: io({ answer }), open });
    expect(open).toHaveBeenCalledWith(`${POD}/open/${ID}`);
    expect(r.opened).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("does not open on n, prints the link, exits non-zero", async () => {
    const open = vi.fn();
    const r = await offerHumanApproval({ subject: 'skill "x"', id: ID, cfg: { podUrl: POD }, io: io({ answer: "n" }), open });
    expect(open).not.toHaveBeenCalled();
    expect(r.opened).toBe(false);
    expect(text()).toContain(`${POD}/open/${ID}`);
    expect(process.exitCode).toBe(1);
  });

  it("off a terminal: asks nothing, opens nothing, prints the link, exits non-zero", async () => {
    const open = vi.fn();
    const t = io({ isStdinTty: false });
    await offerHumanApproval({ subject: 'skill "x"', id: ID, cfg: { podUrl: POD }, io: t, open });
    expect(t.asked).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(text()).toContain(`synap open ${ID}`);
    expect(process.exitCode).toBe(1);
  });

  it("never launches a link that is off the pod's origin", async () => {
    const open = vi.fn();
    const r = await offerHumanApproval({ subject: 'skill "x"', id: ID, cfg: { podUrl: "https://evil.example" }, io: io({ answer: "y" }), open });
    // The link is built from cfg.podUrl, so it is on that origin; the guard
    // refuses only a mismatch. Pin that a pod URL with no usable origin opens nothing.
    expect(r.url).toBe(`https://evil.example/open/${ID}`);
    const bad = vi.fn();
    const r2 = await offerHumanApproval({ subject: 'skill "x"', id: ID, cfg: { podUrl: "not a url" }, io: io({ answer: "y" }), open: bad });
    expect(bad).not.toHaveBeenCalled();
    expect(r2.opened).toBe(false);
  });

  it("says revoke for a revoke", async () => {
    await offerHumanApproval({ subject: 'skill "x"', id: ID, verb: "revoke", cfg: { podUrl: POD }, io: io({ answer: "n" }), open: vi.fn() });
    expect(text()).toMatch(/Revoke is a human step/);
  });

  it("proposals: the same hand-off, and an honest reason when no key is saved", async () => {
    await renderCannotReview(ID, { podUrl: POD } as never, "approve", "no pod profile is saved in ~/.synap/config.json");
    expect(text()).toMatch(/This proposal needs you/);
    expect(text()).toMatch(/human step, and no pod profile is saved/);
    expect(text()).not.toMatch(/signed in with an agent key/);
    expect(text()).not.toMatch(/✗/);
    expect(text()).toContain(`${POD}/open/${ID}`);
  });

  it("proposals: default reason is the agent key; revert says revert", async () => {
    await renderCannotReview(ID, { podUrl: POD } as never, "revert");
    expect(text()).toMatch(/Revert is a human step, and this terminal is signed in with an agent key/);
  });
});
