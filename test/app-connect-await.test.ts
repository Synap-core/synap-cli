/**
 * `synap app connect` waits through the shared `awaitProposal`, whose first
 * read is immediate: a request already decided at filing (a lab pod applies it
 * directly) must return at once, not after a poll interval, and a decided
 * "no" must throw. Pod calls are a stubbed `fetch`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { awaitAppApproval } from "../src/commands/app.js";

const creds = { podUrl: "https://ui-lab.pod.synap.live", apiKey: "k", userId: "cli" } as never;

function stubProposal(status: string) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "p1", status }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("awaitAppApproval", () => {
  it("returns on the first read when the request was applied at filing (no poll wait)", async () => {
    const f = stubProposal("approved");
    const t0 = Date.now();
    await awaitAppApproval("p1", creds, "demo", "https://x/review", { intervalMs: 5000, timeoutMs: 8000 });
    expect(Date.now() - t0).toBeLessThan(900);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("an auto-approved request counts as approved", async () => {
    stubProposal("auto_approved");
    await expect(awaitAppApproval("p1", creds, "demo", "https://x/review", { intervalMs: 5000 })).resolves.toBeUndefined();
  });

  it("a rejected request throws the not-approved error at once", async () => {
    stubProposal("rejected");
    await expect(awaitAppApproval("p1", creds, "demo", "https://x/review")).rejects.toThrow(/was not approved/);
  });

  it("a pending request that never decides times out, naming the review URL", async () => {
    stubProposal("pending");
    await expect(
      awaitAppApproval("p1", creds, "demo", "https://x/review", { intervalMs: 20, timeoutMs: 100 })
    ).rejects.toThrow(/Timed out.*https:\/\/x\/review/);
  });
});
