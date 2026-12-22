/**
 * `synap import` of a real vault (2026-12-09, ~370 md + ~38 binaries): a binary
 * over ~7.5 MB became a >10 MB `/capture/structure` body and the pod answered
 * 413; a corpus job sat in `created` for 49 min while the CLI polled silently;
 * the run could not be followed once the terminal closed.
 *
 * Pinned here, each at the wire (hub transport mocked, no pod, no timer):
 *   1. a binary too big for the capture body goes through the store-first door
 *      (presigned PUT + ONE enqueue-units job) and NEVER to /capture/structure;
 *   2. a file over the pod's per-type cap is never sent: skipped, with its
 *      reason, the rest of the run goes on, and the exit code is non-zero;
 *   3. a corpus whose ONE request would pass the 10 MB cap is refused before
 *      any byte is sent; a 413 from a pod is said plainly;
 *   4. the run's pod-admin page is printed after the enqueue and is in --json;
 *   5. a job stuck in `created` gets ONE clear line after 2 min, with the
 *      pod's reason when it sends one — never the same line twice.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MB = 1024 * 1024;

const h = vi.hoisted(() => {
  class HubError extends Error {
    status: number;
    detail?: string;
    constructor(message: string, status: number, detail?: string) {
      super(message);
      this.status = status;
      this.detail = detail;
    }
  }
  const state = {
    enqueued: [] as Array<Record<string, unknown>>,
    corpusResponse: {} as Record<string, unknown>,
    analyze413: false,
    /** Mint calls answered before the door answers 404 (Infinity = never). */
    mintOkCalls: Infinity,
    mintCalls: 0,
    /** The units-job read throws (a network blip). */
    unitsPollThrows: false,
  };
  return {
    HubError,
    state,
    hubPost: vi.fn(async (path: string, body: any) => {
      if (path === "/import/enqueue-corpus") return state.corpusResponse;
      if (path === "/import/analyze") {
        if (state.analyze413) {
          throw new HubError("Hub POST /import/analyze failed (413)", 413, "Request body must be less than 10MB");
        }
        return { operations: [], summary: "nothing" };
      }
      if (path === "/import/unit-uploads") {
        if (state.mintCalls++ >= state.mintOkCalls) {
          throw new HubError("Hub POST /import/unit-uploads failed (404)", 404);
        }
        return {
          uploads: body.files.map((_: unknown, i: number) => ({
            uploadUrl: `https://storage.test/put/${i}`,
            method: "PUT",
            headers: { "Content-Type": "application/pdf" },
            uploadToken: `imports/user-1/${i}/file`,
          })),
        };
      }
      if (path === "/import/enqueue-units") {
        state.enqueued = body.units;
        return { queued: true, jobId: "44444444-4444-4444-8444-444444444444", unitCount: body.units.length };
      }
      if (path === "/capture/structure") return { proposals: [] };
      return {};
    }),
    hubGet: vi.fn(async (path: string) => {
      if (path.startsWith("/import/units-job/")) {
        if (state.unitsPollThrows) throw new Error("fetch failed");
        const results: Record<string, unknown> = {};
        state.enqueued.forEach((u, i) => {
          results[u.key as string] = { status: "stored", entityId: `ent-${i}`, audio: true, audioSkippedReason: null };
        });
        return {
          jobId: "44444444-4444-4444-8444-444444444444",
          state: "completed",
          output: { total: state.enqueued.length, stored: state.enqueued.length, proposed: 0, failed: 0, results },
        };
      }
      return { workspaces: [] };
    }),
  };
});

vi.mock("../src/lib/hub-client.js", () => ({
  hubPost: h.hubPost,
  hubGet: h.hubGet,
  resolveHubConfig: vi.fn(async () => ({
    podUrl: "https://sillage.pod.synap.live",
    apiKey: "test-key",
    userId: "user-1",
  })),
  resolveUserId: vi.fn(async () => "user-1"),
  resolveActiveSessionId: vi.fn(() => undefined),
  renderHubError: vi.fn(),
  HubError: h.HubError,
}));

vi.mock("../src/lib/approval-poll.js", () => ({
  pollForApproval: vi.fn(async (opts: any) => {
    const data = { jobId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301", state: "completed" };
    opts.onTick?.({ data, elapsedMs: 1000 });
    return opts.onApproved(data);
  }),
}));

import { storeFilesFirst } from "../src/lib/store-first-units.js";
import {
  binaryLane,
  corpusPollLines,
  corpusRunLines,
  importData,
  importExitCode,
  runUrlFor,
  CORPUS_WAITING_NOTICE_MS,
} from "../src/commands/import.js";

let dir: string;
let exitCode: number | undefined;
let stdout: string[];
let stderr: string[];
let putUrls: string[];

class ExitSignal extends Error {}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "synap-import-run-"));
  h.hubPost.mockClear();
  h.hubGet.mockClear();
  h.state.enqueued = [];
  h.state.analyze413 = false;
  h.state.mintOkCalls = Infinity;
  h.state.mintCalls = 0;
  h.state.unitsPollThrows = false;
  h.state.corpusResponse = {
    queued: true,
    jobId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    itemCount: 3,
    workspaceId: null,
    sessionId: "55555555-5555-4555-8555-555555555555",
  };
  exitCode = undefined;
  stdout = [];
  stderr = [];
  putUrls = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    stdout.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    stderr.push(a.map(String).join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code;
    throw new ExitSignal("exit");
  }) as never);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      putUrls.push(url);
      return new Response("", { status: 200 });
    })
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function file(name: string, bytes: number | string): string {
  const p = join(dir, name);
  writeFileSync(p, typeof bytes === "string" ? bytes : Buffer.alloc(bytes, 7));
  return p;
}

async function run(paths: string[], opts: Record<string, unknown> = { json: true, yes: true }) {
  try {
    await importData(paths, opts);
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  }
  const payload = stdout.join("\n");
  const start = payload.indexOf("{\n");
  return opts.json && start >= 0 ? JSON.parse(payload.slice(start)) : null;
}

const posted = () => h.hubPost.mock.calls.map((c) => c[0] as string);

// ─── which door a binary takes ────────────────────────────────────────────────

describe("binaryLane", () => {
  it("keeps a binary whose base64 body fits on the capture door (it extracts)", () => {
    expect(binaryLane(1 * MB, "application/pdf")).toEqual({ lane: "capture" });
    expect(binaryLane(7 * MB, "image/png")).toEqual({ lane: "capture" });
  });

  it("sends a binary whose base64 body would pass 10 MB to the store-first door", () => {
    expect(binaryLane(8 * MB, "application/pdf")).toEqual({ lane: "store-first" });
    expect(binaryLane(50 * MB, "video/mp4")).toEqual({ lane: "store-first" });
  });

  it("skips, with the cap in the reason, a file over the pod's cap for its type", () => {
    const pdf = binaryLane(11 * MB, "application/pdf");
    expect(pdf.lane).toBe("skip");
    expect(pdf.lane === "skip" && pdf.reason).toContain("10.0 MB limit for application/pdf");
    expect(binaryLane(600 * MB, "video/mp4").lane).toBe("skip");
  });

  it("skips a big file of a type the pod's file store refuses", () => {
    const r = binaryLane(9 * MB, "application/octet-stream");
    expect(r.lane === "skip" && r.reason).toContain("does not accept application/octet-stream");
  });
});

// ─── tasks 1 + 2 at the wire ──────────────────────────────────────────────────

describe("a big binary goes store-first, never to /capture/structure", () => {
  it("8 MB pdf: one mint, one PUT to storage, one enqueue-units job, stored as a file entity", async () => {
    const pdf = file("scan.pdf", 8 * MB);
    const out = await run([pdf]);

    expect(posted()).toEqual(["/import/unit-uploads", "/import/enqueue-units"]);
    expect(posted()).not.toContain("/capture/structure");
    expect(putUrls).toEqual(["https://storage.test/put/0"]);
    expect(h.state.enqueued).toHaveLength(1);
    expect(h.state.enqueued[0]).toMatchObject({ title: "scan.pdf", profileSlug: "file", uploadToken: "imports/user-1/0/file" });
    // Every request body the pod saw is under its cap.
    for (const [, body] of h.hubPost.mock.calls) {
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(10 * MB);
    }
    expect(out.imported[0]).toMatchObject({ label: pdf, status: "stored", entityId: "ent-0" });
    expect(exitCode).toBeUndefined();
  });
});

describe("a file that cannot be sent is skipped with its reason; the rest goes on", () => {
  it("11 MB pdf in a vault folder: never sent, listed with why, text still imported, exit 1", async () => {
    file("a.md", "# A\n\nalpha\n");
    file("b.md", "# B\n\nbeta\n");
    file("c.md", "# C\n\ngamma\n");
    file("huge.pdf", 11 * MB);
    const out = await run([dir]);

    expect(posted()).toContain("/import/enqueue-corpus");
    expect(posted()).not.toContain("/capture/structure");
    expect(posted()).not.toContain("/import/unit-uploads");
    const skipped = out.imported.find((o: any) => o.label === "huge.pdf");
    expect(skipped).toMatchObject({ status: "skipped" });
    expect(skipped.skipReason).toContain("over the pod's 10.0 MB limit");
    expect(exitCode).toBe(1);
  });

  it("human summary lists the skipped file with its reason", async () => {
    file("a.md", "# A\n");
    file("huge.pdf", 11 * MB);
    await run([dir], { yes: true });
    const all = stdout.join("\n");
    expect(all).toMatch(/huge\.pdf: skipped — .*10\.0 MB limit for application\/pdf/);
  });

  it("a lone text file over the cap is refused before /capture/structure, as skipped", async () => {
    const big = file("big.md", "x".repeat(11 * MB));
    const out = await run([big]);
    expect(posted()).not.toContain("/capture/structure");
    expect(out.imported[0].status).toBe("skipped");
    expect(out.imported[0].skipReason).toContain("not sent: the /capture/structure request would be");
  });

  it("a person declining at the prompt is not the same as a file that could not be sent", () => {
    expect(importExitCode([{ status: "skipped" }])).toBe(0);
    expect(importExitCode([{ status: "skipped", skipReason: "too big" }])).toBe(1);
  });
});

describe("the store-first job keeps running on the pod", () => {
  it("a failed READ of the job is not a failed import: queued with its job id, exit 0", async () => {
    h.state.unitsPollThrows = true;
    const pdf = file("scan.pdf", 8 * MB);
    const out = await run([pdf]);
    expect(posted()).toContain("/import/enqueue-units");
    expect(out.imported[0]).toMatchObject({
      label: pdf,
      status: "queued",
      jobId: "44444444-4444-4444-8444-444444444444",
    });
    expect(exitCode).toBeUndefined();
  });

  it("the human line says the pod keeps storing it, never failed", async () => {
    h.state.unitsPollThrows = true;
    await run([file("scan.pdf", 8 * MB)], { yes: true });
    const all = stdout.join("\n");
    expect(all).toContain("scan.pdf: still being brought in on your pod — nothing is lost");
    expect(all).toContain("the pod keeps storing the file");
    expect(stderr.join("\n")).not.toMatch(/scan\.pdf: .*fetch failed/);
  });

  it("the door turning unavailable at a later batch: earlier uploads still go in the job", async () => {
    h.state.mintOkCalls = 1; // batch 1 (100 files) minted; batch 2 answers 404
    const files = Array.from({ length: 101 }, (_, i) => {
      const p = file(`f${i}.pdf`, "tiny");
      return { key: `k${i}`, label: `f${i}.pdf`, absPath: p, filename: `f${i}.pdf`, mimeType: "application/pdf", size: 8 * MB };
    });
    const res = await storeFilesFirst(files, { podUrl: "https://x", apiKey: "k" } as any, { json: true });
    expect(h.state.enqueued).toHaveLength(100);
    expect(res.filter((r) => r.status === "stored")).toHaveLength(100);
    expect(res[100]).toMatchObject({ label: "f100.pdf", status: "unavailable" });
  });
});

// ─── task 2: the corpus body ──────────────────────────────────────────────────

describe("the corpus request is refused before sending when it would pass ITS cap (48 MB)", () => {
  it("4 × 5 MB markdown (20 MB, over the generic 10 MB, under the corpus door's 48 MB) is sent", async () => {
    const paths = ["a", "b", "c", "d"].map((n) => file(`${n}.md`, `# ${n}\n` + "y".repeat(5 * MB)));
    const out = await run(paths);
    expect(posted()).toContain("/import/enqueue-corpus");
    expect(out.imported[0].status).toBe("proposed");
  });

  it("5 × 10 MB markdown (50 MB): no enqueue-corpus POST, failed with size, cap and what to do", async () => {
    const paths = ["a", "b", "c", "d", "e"].map((n) => file(`${n}.md`, `# ${n}\n` + "y".repeat(10 * MB)));
    const out = await run(paths);
    expect(posted()).not.toContain("/import/enqueue-corpus");
    const err = out.imported[0].error as string;
    expect(out.imported[0].status).toBe("failed");
    expect(err).toContain("not sent: the /import/enqueue-corpus request would be 50.0 MB");
    expect(err).toContain("48.0 MB request cap");
    expect(err).toContain("import the folder in parts");
    expect(exitCode).toBe(1);
  });

  it("a 413 from a pod is said plainly, not as a raw transport error", async () => {
    h.state.analyze413 = true;
    const paths = ["a", "b"].map((n) => file(`${n}.md`, `# ${n}\n`));
    const out = await run(paths);
    expect(out.imported[0].error).toContain("the pod refused the batch of 2 files as too large (HTTP 413)");
    expect(out.imported[0].error).toContain("Request body must be less than 10MB");
  });
});

// ─── task 3: the run link ─────────────────────────────────────────────────────

describe("the run's pod-admin page", () => {
  it("is the session page on the pod-admin origin", () => {
    expect(runUrlFor("https://sillage.pod.synap.live", "s-1")).toBe(
      "https://admin.sillage.pod.synap.live/open/session/s-1"
    );
  });

  it("is in --json as runUrl + sessionId, read from the enqueue reply", async () => {
    const paths = ["a", "b", "c"].map((n) => file(`${n}.md`, `# ${n}\n`));
    const out = await run(paths);
    const url = "https://admin.sillage.pod.synap.live/open/session/55555555-5555-4555-8555-555555555555";
    expect(out.runUrl).toBe(url);
    expect(out.sessionId).toBe("55555555-5555-4555-8555-555555555555");
    expect(out.corpus.runUrl).toBe(url);
  });

  it("is printed right after the send line, before anything else", async () => {
    const paths = ["a", "b", "c"].map((n) => file(`${n}.md`, `# ${n}\n`));
    await run(paths, { yes: true });
    const send = stdout.findIndex((l) =>
      l.includes("Sending 3 notes to your pod. The import runs there; you can close this terminal.")
    );
    expect(send).toBeGreaterThanOrEqual(0);
    expect(stdout[send + 1]).toContain(
      "run: https://admin.sillage.pod.synap.live/open/session/55555555-5555-4555-8555-555555555555"
    );
  });

  it("an older pod (no sessionId): no link, null in --json, the re-poll command still given", async () => {
    delete h.state.corpusResponse.sessionId;
    const paths = ["a", "b", "c"].map((n) => file(`${n}.md`, `# ${n}\n`));
    const out = await run(paths);
    expect(out.runUrl).toBeNull();
    expect(corpusRunLines("j-1", null).join(" ")).toContain("synap import --job-status j-1");
  });
});

// ─── task 4: honest polling ───────────────────────────────────────────────────

describe("corpusPollLines", () => {
  const fresh = { lastPhase: null, waitingReason: null };

  it("says each phase once, in words, never the queue's state", () => {
    let m = fresh;
    const a = corpusPollLines(m, { state: "created" }, 5_000);
    expect(a.lines).toEqual(["waiting for a worker"]);
    m = a.memory;
    expect(corpusPollLines(m, { state: "created" }, 10_000).lines).toEqual([]);
    const b = corpusPollLines(m, { state: "active" }, 15_000);
    expect(b.lines).toEqual(["reading"]);
    // finished / failed are the summary's to say.
    expect(corpusPollLines(b.memory, { state: "completed" }, 20_000).lines).toEqual([]);
    expect(corpusPollLines(b.memory, { state: "failed" }, 20_000).lines).toEqual([]);
  });

  it("stays quiet before 2 min of waiting", () => {
    const m = { lastPhase: "waiting for a worker", waitingReason: null };
    expect(corpusPollLines(m, { state: "created" }, CORPUS_WAITING_NOTICE_MS - 1).lines).toEqual([]);
  });

  it("gives the pod's waiting reason with the phase, and not again", () => {
    const status = { state: "created", waiting: { sinceSeconds: 49 * 60, reason: "no import worker is running" } };
    const first = corpusPollLines(fresh, status, 5_000);
    expect(first.lines).toEqual(["waiting for a worker: no import worker is running"]);
    expect(corpusPollLines(first.memory, status, 10_000).lines).toEqual([]);
  });

  it("falls back to local time on an older pod, and never prints the line twice", () => {
    let m = { lastPhase: "waiting for a worker", waitingReason: null as string | null };
    const first = corpusPollLines(m, { state: "created" }, 3 * 60_000);
    expect(first.lines).toEqual(["still waiting for a worker after 3 min: the pod did not say why"]);
    m = first.memory;
    expect(corpusPollLines(m, { state: "created" }, 4 * 60_000).lines).toEqual([]);
    expect(corpusPollLines(m, { state: "created" }, 30 * 60_000).lines).toEqual([]);
  });

  it("a NEW reason from the pod is said once more", () => {
    const m = { lastPhase: "waiting for a worker", waitingReason: "the pod did not say why" };
    const r = corpusPollLines(m, { state: "created", waiting: { sinceSeconds: 300, reason: "queue paused" } }, 0);
    expect(r.lines).toEqual(["still waiting for a worker after 5 min: queue paused"]);
  });
});
