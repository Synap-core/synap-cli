/**
 * Finding 55b4b295 (round 18, pod cec7cc22): two lines alarmed a person over
 * work the pod had done right.
 *
 * 1. An unchanged re-run: the pod deduplicated onto the pending proposal
 *    before any read (run output `{proposalId, workspaceId, deduplicated: true}`,
 *    no counts). The CLI printed "Your pod did not say how many files it read
 *    … check the run page before you approve." Expected: "Nothing changed:
 *    your import is already waiting for review (d9eade6c)".
 * 2. An AVIF photo the image model does not read: the pod kept the file as
 *    the run's source, and said so, yet the line opened with "failed —
 *    nothing was created".
 */

import { describe, it, expect } from "vitest";
import {
  readCorpusFileOutcome,
  corpusCompletionOutcome,
  corpusOutcomeLines,
  corpusDeduplicatedLine,
  importSummaryLines,
  attachmentLine,
  degradedOutcome,
  CORPUS_OUTCOME_UNAVAILABLE,
  type ItemOutcome,
} from "../src/commands/import.js";
import { degradedMessage, type StructureResult } from "../src/lib/capture-structure.js";

const PROPOSAL = "d9eade6c-1111-4222-8333-444455556666";
const DEDUPED = { proposalId: PROPOSAL, workspaceId: "ws-1", deduplicated: true as const };

describe("an unchanged re-run the pod deduplicated", () => {
  it("is known, nothing failed, and names the waiting proposal", () => {
    expect(readCorpusFileOutcome(DEDUPED)).toEqual({
      known: true,
      deduplicated: true,
      proposalId: PROPOSAL,
      filesProcessed: null,
      filesFailed: 0,
    });
    expect(corpusCompletionOutcome(DEDUPED)).toEqual({ status: "proposed" });
    expect(corpusOutcomeLines(DEDUPED)).toEqual([
      "Nothing changed: your import is already waiting for review (d9eade6c)",
    ]);
  });

  it("a pod that reports no counts and no dedup is still UNKNOWN", () => {
    expect(corpusOutcomeLines({ proposalId: PROPOSAL })).toEqual([CORPUS_OUTCOME_UNAVAILABLE]);
  });

  it("the run summary says nothing changed, never the unknown-outcome warning", () => {
    const outcomes: ItemOutcome[] = [
      {
        label: "corpus:markdown (31 files)",
        status: "proposed",
        batch: {
          source: "markdown",
          fileCount: 31,
          corpus: {
            jobId: "job-1",
            itemCount: 31,
            state: "completed",
            timedOut: false,
            waitedMs: 31_000,
            outcomeKnown: true,
            deduplicated: true,
            filesProcessed: null,
            filesFailed: 0,
            proposalId: PROPOSAL,
          },
        },
      } as unknown as ItemOutcome,
    ];
    const lines = importSummaryLines(outcomes, { podUrl: "https://pod.example" });
    const text = lines.map((l) => l.text);
    expect(text).toContain(corpusDeduplicatedLine(PROPOSAL));
    expect(text).not.toContain(CORPUS_OUTCOME_UNAVAILABLE);
    expect(lines.filter((l) => l.level === "warn")).toEqual([]);
  });
});

describe("an image the pod kept but could not read", () => {
  const said =
    "winesafeTech.png is an AVIF image (its name says image/png), a format the image model does not read. " +
    "The file itself is kept as this run's source (document 8e30bd52).";
  const res: StructureResult = {
    degraded: true,
    degradedReason: "image_format_not_read",
    extraction: { kind: "image", extractor: "vision", warnings: [said] },
    intake: { degradedSourceKept: true, sourceDocumentIds: ["8e30bd52"] },
  };

  it("says kept, not read, and never 'failed — nothing was created'", () => {
    const o = degradedOutcome("winesafeTech.png", res, null, null);
    expect(o.degradedKept).toBe(true);
    const line = attachmentLine(o)!;
    expect(line.startsWith("winesafeTech.png: kept, not read — ")).toBe(true);
    expect(line).not.toMatch(/failed|nothing was created/);
    expect(line).toContain("the file is kept in your pod, not read");
    expect(line).toContain("The file itself is kept as this run's source");
    // Kept already: no advice to upload it again.
    expect(line).not.toContain("synap upload");
  });

  it("a file the pod did NOT keep still says failed — nothing was created", () => {
    const lost = { ...res, intake: { degradedSourceKept: false } };
    const line = attachmentLine(degradedOutcome("x.avif", lost, null, null))!;
    expect(line.startsWith("x.avif: failed — ")).toBe(true);
    expect(line).toContain("nothing was created");
    // An older pod that says nothing about the intake is never read as kept.
    expect(degradedMessage({ ...res, intake: undefined })).toContain("nothing was created");
  });
});
