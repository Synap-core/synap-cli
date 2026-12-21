import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hubDelete, hubGet, hubPatch, hubPost, type HubConfig } from "./hub-client.js";

const cfg = { podUrl: "https://pod.example.test", apiKey: "k", userId: "cli" } as HubConfig;

/**
 * AbortSignal.timeout() runs on Node's own timers, which fake timers do not
 * move. Rebuild it on setTimeout so the test clock drives it exactly as the
 * real clock drives the real one.
 */
function fakeClockTimeoutSignal() {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException("timed out", "TimeoutError")), ms);
    return c.signal;
  });
}

describe("hub calls retry a 429 with a fresh timeout per attempt", () => {
  let calls: number;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fakeClockTimeoutSignal();
    calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        calls++;
        if (init.signal?.aborted) throw init.signal.reason;
        if (calls === 1) {
          return new Response("slow down", { status: 429, headers: { "Retry-After": "20" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const cases: Array<[string, () => Promise<unknown>]> = [
    ["GET", () => hubGet("/x", {}, cfg)],
    ["POST", () => hubPost("/x", {}, cfg)],
    ["PATCH", () => hubPatch("/x", {}, cfg)],
    ["DELETE", () => hubDelete("/x", cfg)],
  ];
  for (const [name, run] of cases) {
    it(`${name} succeeds after waiting 20s on a 429 with a 15s timeout`, async () => {
      const p = run();
      // Settle first so a rejection is never left unhandled while time advances.
      const settled = p.then(
        (v) => ({ v }),
        (e) => ({ e })
      );
      await vi.advanceTimersByTimeAsync(21_000);
      const out = await settled;
      expect(out).toEqual({ v: { ok: true } });
      expect(calls).toBe(2);
    });
  }
});

describe("hub writes follow the pod's guarded-write protocol", () => {
  const OP = "7f6b0c1e-0000-4000-8000-000000000001";
  const j = (body: unknown, status: number, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const seen: Array<{ url: string; method?: string; headers: Record<string, string> }> = [];
  function script(answers: Array<() => Response>) {
    seen.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        seen.push({ url, method: init.method, headers: init.headers as Record<string, string> });
        const next = answers.shift();
        if (!next) throw new Error("unexpected extra call");
        return next();
      })
    );
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fakeClockTimeoutSignal();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const pending = () => j({ outcome: "pending", operationId: OP }, 202);
  const done = (body: unknown) => () =>
    j({ operationId: OP, status: "done", answer: { status: 200, contentType: "application/json", body } }, 200);

  it("sends X-Synap-Deadline-Ms on a write, not on a read", async () => {
    script([() => j({ ok: 1 }, 200), () => j({ ok: 1 }, 200)]);
    await hubPost("/x", {}, cfg, 12_000);
    await hubGet("/x", {}, cfg);
    expect(seen[0].headers["X-Synap-Deadline-Ms"]).toBe("12000");
    expect(seen[1].headers["X-Synap-Deadline-Ms"]).toBeUndefined();
  });

  it("follows a 202 pending to the write's own answer", async () => {
    script([pending, () => j({ operationId: OP, status: "running" }, 200), done({ id: "e1" })]);
    const p = hubPost("/capture/execute", {}, cfg);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(p).resolves.toEqual({ id: "e1" });
    expect(seen.map((c) => c.url)).toEqual([
      "https://pod.example.test/api/hub/capture/execute",
      `https://pod.example.test/api/hub/operations/${OP}`,
      `https://pod.example.test/api/hub/operations/${OP}`,
    ]);
    expect(seen[1].headers["Idempotency-Key"]).toBeUndefined();
  });

  it("follows a 409 IN_PROGRESS that names its operation", async () => {
    script([() => j({ code: "IN_PROGRESS", operationId: OP }, 409, { "Retry-After": "2" }), done({ id: "e2" })]);
    const p = hubPost("/x", {}, cfg);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toEqual({ id: "e2" });
  });

  it("a write still running past the wait fails WRITE_PENDING, not a timeout", async () => {
    script([pending, ...Array.from({ length: 40 }, () => () => j({ operationId: OP, status: "running" }, 200))]);
    const settled = hubPost("/x", {}, cfg).then(
      () => null,
      (e: { code?: string }) => e
    );
    await vi.advanceTimersByTimeAsync(70_000);
    const err = await settled;
    expect(err?.code).toBe("WRITE_PENDING");
  });

  it("a failed poll after the 202 keeps the operation id: WRITE_PENDING, not a generic error", async () => {
    // Without the fix the poll's 503 became a generic "HTTP 503" HubError with no id.
    script([pending, () => j({ error: "down" }, 503)]);
    const settled = hubPost("/x", {}, cfg).then(
      () => null,
      (e: { code?: string; status?: number; message?: string }) => e
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const err = await settled;
    expect(err?.code).toBe("WRITE_PENDING");
    expect(err?.status).toBe(0);
    expect(err?.message).toContain(OP);
  });

  it("a non-JSON poll body is WRITE_PENDING with the id, not a SyntaxError", async () => {
    // Without the fix the unguarded opRes.json() threw a raw SyntaxError.
    script([pending, () => new Response("<html>bad gateway</html>", { status: 200 })]);
    const settled = hubPost("/x", {}, cfg).then(
      () => null,
      (e: { code?: string; message?: string }) => e
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const err = await settled;
    expect(err?.code).toBe("WRITE_PENDING");
    expect(err?.message).toContain(OP);
  });

  it("a 429 wait on the poll never sleeps past the remaining budget", async () => {
    // Without the fix the poll slept the pod's 70s Retry-After (past the 60s budget) before giving up.
    script([pending, () => j({ error: "slow" }, 429, { "Retry-After": "70" })]);
    const settled = hubPost("/x", {}, cfg).then(
      () => null,
      (e: { code?: string }) => e
    );
    await vi.advanceTimersByTimeAsync(62_000);
    const err = await settled;
    expect(err?.code).toBe("WRITE_PENDING");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a 503 WRITE_LOOKUP_FAILED (nothing was sent), once it clears", async () => {
    script([() => j({ code: "WRITE_LOOKUP_FAILED", outcome: "not_sent" }, 503), () => j({ ok: 1 }, 200)]);
    const p = hubPost("/x", {}, cfg);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toEqual({ ok: 1 });
    expect(seen).toHaveLength(2);
  });

  it("a plain 503 write is not re-sent", async () => {
    script([() => j({ error: "x" }, 503)]);
    await expect(hubPost("/x", {}, cfg)).rejects.toThrow(/HTTP 503/);
    expect(seen).toHaveLength(1);
  });

  it("a 422 IDEMPOTENCY_KEY_REUSED surfaces its code", async () => {
    script([() => j({ code: "IDEMPOTENCY_KEY_REUSED" }, 422)]);
    const err = (await hubPost("/x", {}, cfg).catch((e) => e)) as { status: number; code: string };
    expect(err.status).toBe(422);
    expect(err.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });
});
