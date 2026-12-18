/**
 * Two lines alarmed a person over work the pod had done right.
 *
 * 1. Finding 55b4b295 (round 18, pod cec7cc22), an unchanged re-run: the pod
 *    deduplicated onto the pending proposal before any read (run output
 *    `{proposalId, workspaceId, deduplicated: true}`, no counts). The CLI
 *    printed "Your pod did not say how many files it read … check the run page
 *    before you approve." Expected: "Nothing changed since your last import:
 *    it is still waiting for your review: <link>".
 * 2. Finding be596c79, an AVIF photo the image model does not read: the pod
 *    kept the file as the run's source, and said so, yet the line opened with
 *    "failed — nothing was created".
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
const LEAD = "Nothing changed since your last import: it is still waiting for your review";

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
    expect(corpusOutcomeLines(DEDUPED)).toEqual([`${LEAD}: synap open proposal ${PROPOSAL}`]);
  });

  it("links the waiting proposal's page, else the run page", () => {
    const line = corpusDeduplicatedLine("https://pod.example", PROPOSAL, "https://admin.example/run/1");
    expect(line.startsWith(`${LEAD}: https://`)).toBe(true);
    expect(line).toContain(PROPOSAL);
    expect(corpusDeduplicatedLine("https://pod.example", null, "https://admin.example/run/1")).toBe(
      `${LEAD}: https://admin.example/run/1`
    );
    expect(corpusDeduplicatedLine(null, null, null)).toBe(`${LEAD}.`);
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
    expect(text).toContain(corpusDeduplicatedLine("https://pod.example", PROPOSAL));
    expect(text.some((l) => l.startsWith(`${LEAD}: https://`))).toBe(true);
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

  it("says the image was kept as a file and only its reading was skipped, with the pod's reason", () => {
    const o = degradedOutcome("winesafeTech.png", res, null, null);
    expect(o.degradedKept).toBe(true);
    const line = attachmentLine(o)!;
    expect(
      line.startsWith(
        "winesafeTech.png: The image was kept as a file; only its reading was skipped: " +
          "the image model doesn't read this image's format."
      )
    ).toBe(true);
    expect(line).not.toMatch(/failed|nothing was created/);
    expect(line).toContain("The pod says: winesafeTech.png is an AVIF image");
    // Kept already: no advice to upload it again.
    expect(line).not.toContain("synap upload");
  });

  it("the run summary counts it as kept, never as failed", () => {
    const o = degradedOutcome("winesafeTech.png", res, null, null);
    const text = importSummaryLines([o], { podUrl: "https://pod.example" }).map((l) => l.text);
    expect(text).toContain("1 kept as a file, not read");
    expect(text.join("\n")).not.toMatch(/failed|nothing was created/);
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
