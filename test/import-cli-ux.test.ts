/**
 * `synap import` as a person reads it (session d9cadfed): one vocabulary
 * (brought in / read / waiting for your review / created / skipped / failed /
 * needs a home), the run link first, phases instead of queue states, ONE
 * summary with a real Next, the re-import line, attachments asked once, the
 * reason of a failed run. Each pinned on lines, at the wire (hub transport,
 * poll loop and readline mocked; no pod, no timer).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const JOB = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const SESSION = "55555555-5555-4555-8555-555555555555";
const PROPOSAL = "66666666-6666-4666-8666-666666666666";
const RUN = `https://admin.sillage.pod.synap.live/open/session/${SESSION}`;

const h = vi.hoisted(() => {
  const state = {
    corpusResponse: {} as Record<string, unknown>,
    analyzeResponse: {} as Record<string, unknown>,
    /** What the poll answers last: the final job status. */
    finalStatus: {} as Record<string, unknown>,
    pollKind: "completed" as "completed" | "dead" | "refused",
    questions: [] as string[],
    answer: "y",
  };
  return {
    state,
    hubPost: vi.fn(async (path: string) => {
      if (path === "/import/enqueue-corpus") return state.corpusResponse;
      if (path === "/import/analyze") return state.analyzeResponse;
      if (path === "/capture/structure") {
        return { proposals: [{ profileSlug: "file", title: "an attachment" }], relations: [] };
      }
      if (path === "/capture/execute") return { created: [{ id: "e1" }], relations: [] };
      return {};
    }),
  };
});

vi.mock("../src/lib/hub-client.js", () => ({
  hubPost: h.hubPost,
  hubGet: vi.fn(async () => ({ workspaces: [] })),
  resolveHubConfig: vi.fn(async () => ({
    podUrl: "https://sillage.pod.synap.live",
    apiKey: "k",
    userId: "user-1",
  })),
  resolveUserId: vi.fn(async () => "user-1"),
  resolveActiveSessionId: vi.fn(() => undefined),
  renderHubError: vi.fn(),
  HubError: class HubError extends Error {},
}));

vi.mock("../src/lib/approval-poll.js", () => ({
  pollForApproval: vi.fn(async (opts: any) => {
    if (h.state.pollKind === "refused") {
      // What a key the corpus-job door refuses gets back on every poll.
      const refusal = { error: "This door does not support scoped keys yet" };
      opts.onTick?.({ data: refusal, elapsedMs: 5_000 });
      if (opts.isRejected(refusal)) throw new Error(opts.rejectedError);
      throw new Error("__corpus_timeout__");
    }
    const data = { jobId: JOB, ...h.state.finalStatus };
    opts.onTick?.({ data: { jobId: JOB, state: "created" }, elapsedMs: 1_000 });
    opts.onTick?.({ data: { jobId: JOB, state: "active" }, elapsedMs: 40_000 });
    opts.onTick?.({ data, elapsedMs: 80_000 });
    if (h.state.pollKind === "dead") {
      opts.isRejected(data);
      throw new Error(opts.rejectedError);
    }
    return opts.onApproved(data);
  }),
}));

// The one prompt a human run may show: every question is recorded.
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: vi.fn(async (q: string) => {
      h.state.questions.push(q);
      return h.state.answer;
    }),
    close: vi.fn(),
  }),
}));

import {
  batchReadsWithAi,
  corpusHeartbeatLine,
  corpusPhase,
  importData,
  importSummaryLines,
  readReimport,
  reimportLine,
  SUMMARY_LIST_CAP,
  type ItemOutcome,
} from "../src/commands/import.js";

class ExitSignal extends Error {}
let dir: string;
let stdout: string[];
let stderr: string[];
let exitCode: number | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "synap-import-ux-"));
  h.hubPost.mockClear();
  h.state.corpusResponse = { queued: true, jobId: JOB, itemCount: 3, workspaceId: null, sessionId: SESSION };
  h.state.analyzeResponse = { operations: [], summary: "nothing" };
  h.state.finalStatus = {
    state: "completed",
    output: { proposalId: PROPOSAL, filesProcessed: 3, filesFailed: 0 },
  };
  h.state.pollKind = "completed";
  h.state.questions = [];
  h.state.answer = "y";
  stdout = [];
  stderr = [];
  exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void stdout.push(a.map(String).join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void stderr.push(a.map(String).join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
    exitCode = c;
    throw new ExitSignal("exit");
  }) as never);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function notes(n: number): void {
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `n${i}.md`), `# N${i}\n\nbody ${i}\n`);
}
function images(n: number): void {
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `img${i}.png`), Buffer.alloc(64, i));
}

async function run(opts: Record<string, unknown> = {}) {
  try {
    await importData([dir], opts);
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  }
  const text = stdout.join("\n");
  const start = text.indexOf("{\n");
  return opts.json && start >= 0 ? JSON.parse(text.slice(start)) : null;
}

const all = () => [...stdout, ...stderr].join("\n");
const posted = () => h.hubPost.mock.calls.map((c) => c[0] as string);
/** Words the human output must never use (machine fields keep them). */
const BANNED = /\b(structured|stored|proposed|degraded|materiali[sz]es?|corpus|job|door|import\.graph|pg-boss)\b/i;

// ─── 1 + 3: the send line, the run link first, one summary ────────────────────

describe("a background import, start to end", () => {
  it("sends, prints the run link FIRST, and ends with one summary in the shared words", async () => {
    notes(3);
    await run({ yes: true });
    const send = stdout.findIndex((l) => l.includes("Sending 3 notes to your pod. The import runs there; you can close this terminal."));
    expect(send).toBeGreaterThanOrEqual(0);
    expect(stdout[send + 1]).toContain(`run: ${RUN}`);

    const text = all();
    // Heartbeat phases, never the queue's state words.
    expect(text).toContain("waiting for a worker");
    expect(text).toContain("reading");
    expect(text).not.toMatch(/state: |created → active/);

    // files: and run: once each; a run of 3 files with no failure says no "0".
    expect(stdout.filter((l) => l.includes("files: ")).length).toBe(1);
    expect(stdout.filter((l) => l.includes("run: ")).length).toBe(2); // the start + the summary
    expect(text).toContain("files: 3 brought in · 3 read");
    expect(text).toContain("1 waiting for your review");
    expect(text).not.toMatch(/\b0 (failed|skipped|created|read)\b/);
    // Next names the real proposal, never a placeholder.
    expect(text).toContain(`Next: review and approve it on the run page (or: synap open proposal ${PROPOSAL})`);
    expect(text).not.toContain("<id>");
    // No machine words in the human output (paths and ids aside).
    const prose = text.replace(/https?:\S+/g, "").replace(/synap import --job-status \S+/g, "");
    expect(prose).not.toMatch(BANNED);
    expect(exitCode).toBeUndefined();
  });

  it("--json keeps its machine fields", async () => {
    notes(3);
    const out = await run({ json: true, yes: true });
    expect(out.imported[0]).toMatchObject({ status: "proposed", label: "corpus:markdown (3 files)" });
    expect(out.corpus).toMatchObject({ jobId: JOB, state: "completed", proposalId: PROPOSAL, runUrl: RUN });
    expect(out.nextSteps.map((s: any) => s.command)).toContain("synap proposals list");
  });
});

// ─── 2: heartbeat ─────────────────────────────────────────────────────────────

describe("the heartbeat", () => {
  it("names the phase, not the queue state", () => {
    expect(corpusPhase("created")).toBe("waiting for a worker");
    expect(corpusPhase("retry")).toBe("waiting for a worker");
    expect(corpusPhase("active")).toBe("reading");
    expect(corpusPhase("completed")).toBe("finished");
    expect(corpusPhase("expired")).toBe("failed");
  });

  it("says how many files were read when the pod reports it", () => {
    const line = corpusHeartbeatLine(
      "reading",
      { state: "active", progress: { filesProcessed: 120, filesTotal: 400 } },
      400,
      6 * 60_000,
      2 * 60 * 60_000
    );
    expect(line).toBe("… reading · 120 of 400 read · 6m so far (this terminal waits up to 2h)");
    expect(corpusHeartbeatLine("reading", null, 400, 60_000, 600_000)).not.toContain("of 400");
  });
});

// ─── 3: the summary ───────────────────────────────────────────────────────────

describe("importSummaryLines", () => {
  const ctx = { podUrl: "https://sillage.pod.synap.live" };

  it("caps the skipped list at 10, then +N more", () => {
    const outcomes: ItemOutcome[] = Array.from({ length: 14 }, (_, i) => ({
      label: `big${i}.mov`,
      status: "skipped" as const,
      skipReason: "too big",
    }));
    const lines = importSummaryLines(outcomes, ctx).map((l) => l.text);
    expect(lines.filter((l) => l.startsWith("– big")).length).toBe(SUMMARY_LIST_CAP);
    expect(lines).toContain("+4 more (run with --json for the full list)");
    expect(lines).toContain("14 skipped");
  });

  it("leaves zero parts out", () => {
    const lines = importSummaryLines([{ label: "a.png", status: "stored", entities: 2 }], ctx).map((l) => l.text);
    expect(lines).toEqual(["2 created"]);
  });

  it("a run that is still going gives the real check command as Next", () => {
    const outcomes: ItemOutcome[] = [
      {
        label: "corpus:markdown (400 files)",
        status: "queued",
        batch: {
          source: "markdown",
          fileCount: 400,
          corpus: { jobId: JOB, itemCount: 400, state: "active", timedOut: true, waitedMs: 7_200_000, runUrl: RUN },
        },
      },
    ];
    const lines = importSummaryLines(outcomes, ctx).map((l) => l.text);
    expect(lines).toContain("files: 400 brought in");
    expect(lines).toContain("1 still running on your pod");
    expect(lines).toContain(`Next: synap import --job-status ${JOB}`);
    expect(lines.filter((l) => l.startsWith("run: "))).toEqual([`run: ${RUN}`]);
  });
});

describe("the pod's warnings on a clean run", () => {
  it("are said, so 66 brought in and 62 read add up (dogfood S2, 15 Dec 2026)", () => {
    const outcomes: ItemOutcome[] = [
      {
        label: "corpus:markdown (66 files)",
        status: "proposed",
        batch: {
          source: "markdown",
          fileCount: 66,
          corpus: {
            jobId: JOB,
            itemCount: 66,
            state: "completed",
            timedOut: false,
            waitedMs: 200_000,
            runUrl: RUN,
            outcomeKnown: true,
            filesProcessed: 62,
            filesFailed: 0,
            findings: [
              { id: "empty-files", severity: "warn", message: "4 empty file(s) skipped, nothing to import: a.md, b.md." },
              { id: "linked-existing", severity: "info", message: "2 op(s) link to existing entities (good merge)." },
            ],
          },
        },
      } as unknown as ItemOutcome,
    ];
    const lines = importSummaryLines(outcomes, { podUrl: "https://sillage.pod.synap.live" }).map((l) => l.text);
    expect(lines).toContain("4 empty file(s) skipped, nothing to import: a.md, b.md.");
    expect(lines.join("\n")).not.toContain("good merge");
  });
});

// ─── 4: re-import ─────────────────────────────────────────────────────────────

describe("re-import feedback", () => {
  it("reads the pod's summary and leaves zeros out", () => {
    const c = readReimport({ changed: 12, conflicts: 2, missing: 5, unchanged: 380, moved: 0 })!;
    expect(reimportLine(c)).toBe("re-import: 12 changed · 2 kept your pod edit · 5 missing from the folder");
    expect(reimportLine(readReimport({ changed: 3, conflicts: 0, missing: 0 })!)).toBe("re-import: 3 changed");
    expect(reimportLine(readReimport({ unchanged: 9 })!)).toBe("re-import: nothing changed since the last import");
    expect(readReimport(undefined)).toBeNull();
  });

  it("the AI structures a vault by default, on both doors (founder, 14 Dec 2026)", async () => {
    const bodyOf = (door: string) =>
      ((h.hubPost.mock.calls.find((c) => c[0] === door) as unknown[])[1] as {
        aiStructure?: boolean;
      });
    notes(3);
    await run({ yes: true });
    expect(bodyOf("/import/enqueue-corpus").aiStructure).toBe(true);

    h.hubPost.mockClear();
    h.state.analyzeResponse = { operations: [{ op: "create_entity" }], sessionId: SESSION };
    await run({ dryRun: true });
    expect(bodyOf("/import/analyze").aiStructure).toBe(true);
  });

  it("--no-ai reads each file as one note, on both doors", async () => {
    const bodyOf = (door: string) =>
      ((h.hubPost.mock.calls.find((c) => c[0] === door) as unknown[])[1] as {
        aiStructure?: boolean;
      });
    notes(3);
    await run({ yes: true, ai: false });
    expect(bodyOf("/import/enqueue-corpus").aiStructure).toBe(false);
    h.hubPost.mockClear();
    h.state.analyzeResponse = { operations: [{ op: "create_entity" }], sessionId: SESSION };
    await run({ dryRun: true, ai: false });
    expect(bodyOf("/import/analyze").aiStructure).toBe(false);
    expect(all()).not.toContain("Preview without the AI");
  });

  it("a large preview reads without the AI and says so (239 notes timed out at 300 s)", async () => {
    notes(30);
    h.state.analyzeResponse = { operations: [{ op: "create_entity" }], sessionId: SESSION };
    await run({ dryRun: true });
    const preview = h.hubPost.mock.calls.find((c) => c[0] === "/import/analyze")!;
    expect(((preview as unknown[])[1] as { aiStructure?: boolean }).aiStructure).toBe(false);
    expect(all()).toContain("Preview without the AI");
  });

  it("a poll the pod refuses says so, never 'waiting for a worker' (dogfood 14 Dec)", async () => {
    notes(3);
    h.state.pollKind = "refused";
    await run({ yes: true });
    const text = all();
    expect(text).toContain("does not show this run's progress to this key");
    expect(text).not.toContain("waiting for a worker");
  });

  it("a first import of a folder is not a re-import (dogfood 14 Dec: it said 'nothing changed')", () => {
    // What the pod sends the first time a folder is imported.
    expect(readReimport({ files: 12, new: 11, unchanged: 0, changed: 0, moved: 0, missing: 0, deletedInPod: 0 })).toBeNull();
  });

  it("says new, moved and deleted-in-pod files too", () => {
    const c = readReimport({ files: 14, new: 2, unchanged: 9, changed: 1, moved: 1, missing: 1, deletedInPod: 1 })!;
    expect(reimportLine(c)).toBe(
      "re-import: 2 new · 1 changed · 1 moved · 1 missing from the folder · 1 deleted in your pod (not re-created)"
    );
  });

  it("a background re-run prints the line with the run link", async () => {
    notes(3);
    h.state.finalStatus = {
      state: "completed",
      output: {
        proposalId: PROPOSAL,
        filesProcessed: 3,
        filesFailed: 0,
        reimport: { changed: 1, conflicts: 1, missing: 2, unchanged: 1 },
      },
    };
    await run({ yes: true });
    const text = all();
    expect(text).toContain("re-import: 1 changed · 1 kept your pod edit · 2 missing from the folder");
    expect(text).toContain(`run: ${RUN}`);
  });

  it("a synchronous re-run (analyze answer) prints it with its run link", async () => {
    notes(2);
    h.state.analyzeResponse = {
      operations: [{ op: "update_entity" }],
      sessionId: SESSION,
      reimport: { changed: 2, conflicts: 0, missing: 0, unchanged: 0 },
    };
    await run({ dryRun: true });
    const text = all();
    expect(text).toContain("2 files previewed (dry run, nothing written)");
    expect(text).toContain("re-import: 2 changed");
    expect(text).toContain(`run: ${RUN}`);
  });
});

// ─── 5: attachments asked once ────────────────────────────────────────────────

describe("attachments next to notes", () => {
  it("asks ONCE, before anything is sent, then imports them without a prompt each", async () => {
    notes(3);
    images(3);
    h.state.answer = "y";
    await run({});
    expect(h.state.questions).toHaveLength(1);
    expect(h.state.questions[0]).toContain("Also import 3 attachments (images, PDFs)? [y/N] ");
    // The attachments go before the notes: nothing is left to send after "you can close this terminal".
    const p = posted();
    expect(p.filter((x) => x === "/capture/execute")).toHaveLength(3);
    expect(p.lastIndexOf("/capture/execute")).toBeLessThan(p.indexOf("/import/enqueue-corpus"));
    expect(all()).toContain("3 created");
  });

  it("a no imports none of them, says so, and exits 0", async () => {
    notes(3);
    images(2);
    h.state.answer = "";
    await run({});
    expect(h.state.questions).toHaveLength(1);
    expect(posted()).not.toContain("/capture/structure");
    expect(all()).toContain("2 attachments not imported (you said no; --yes imports them)");
    expect(exitCode).toBeUndefined();
  });

  it("--yes imports them without asking; no answer possible (--json) means no", async () => {
    notes(3);
    images(2);
    await run({ yes: true });
    expect(h.state.questions).toHaveLength(0);
    expect(posted().filter((x) => x === "/capture/execute")).toHaveLength(2);

    h.hubPost.mockClear();
    stdout = [];
    const out = await run({ json: true });
    expect(posted()).not.toContain("/capture/structure");
    const skipped = out.imported.filter((o: any) => o.label.endsWith(".png"));
    expect(skipped.map((o: any) => o.status)).toEqual(["skipped", "skipped"]);
  });
});

// ─── 6: a failed run says why ─────────────────────────────────────────────────

describe("a run that failed on the pod", () => {
  it("prints the pod's reason and carries it into --json", async () => {
    notes(3);
    h.state.pollKind = "dead";
    h.state.finalStatus = { state: "failed", output: { message: "Intelligence Service unreachable" } };
    await run({ yes: true });
    expect(stderr.join("\n")).toContain("The import failed on your pod: Intelligence Service unreachable. Nothing was created.");
    expect(exitCode).toBe(1);

    stdout = [];
    const out = await run({ json: true, yes: true });
    expect(out.imported[0].status).toBe("failed");
    expect(out.imported[0].error).toContain("Intelligence Service unreachable");
  });
});

describe("batchReadsWithAi", () => {
  it("reads with the AI unless told not to, never for a CSV, not for a large preview", () => {
    expect(batchReadsWithAi({ source: "markdown", fileCount: 300 })).toBe(true);
    expect(batchReadsWithAi({ source: "markdown", fileCount: 3, ai: false })).toBe(false);
    expect(batchReadsWithAi({ source: "csv", fileCount: 3 })).toBe(false);
    expect(batchReadsWithAi({ source: "markdown", fileCount: 25, dryRun: true })).toBe(true);
    expect(batchReadsWithAi({ source: "markdown", fileCount: 26, dryRun: true })).toBe(false);
  });
});
