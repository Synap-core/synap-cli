/**
 * Round 19 (log d59174f7 rev 11, evidence on finding 55b4b295): every file was
 * read or kept as a file, yet the CLI exited 1; and a `.canvas` file's line
 * said "kept as a file" but still advised "Keep the bytes anyway with
 * `synap import --keep-raw <file>`".
 *
 * A file the pod kept but could not read is not a failure: only its reading was
 * skipped. The exit is non-zero only when a file was neither read nor kept.
 */

import { describe, it, expect } from "vitest";
import {
  importExitCode,
  attachmentLine,
  degradedOutcome,
} from "../src/commands/import.js";
import {
  degradedMessage,
  describeDegradedReason,
  type DegradedReason,
  type StructureResult,
} from "../src/lib/capture-structure.js";

const canvas: StructureResult = {
  degraded: true,
  degradedReason: "unsupported_type",
  extraction: { kind: "file", extractor: "pod", warnings: [] },
  intake: { degradedSourceKept: true, sourceDocumentIds: ["doc-canvas"] },
};

describe("the exit code when files are kept but not read", () => {
  it("exits 0 when every file was read or kept as a file", () => {
    const kept = degradedOutcome("Board.canvas", canvas, null, null);
    expect(kept.degradedKept).toBe(true);
    expect(importExitCode([{ status: "stored" }, kept, { status: "proposed" }])).toBe(0);
  });

  it("stays non-zero when a file was neither read nor kept", () => {
    const lost = degradedOutcome("Board.canvas", { ...canvas, intake: { degradedSourceKept: false } }, null, null);
    expect(importExitCode([{ status: "stored" }, lost])).toBe(1);
    // An older pod that says nothing about keeping it: not kept.
    const unknown = degradedOutcome("Board.canvas", { ...canvas, intake: undefined }, null, null);
    expect(importExitCode([unknown])).toBe(1);
    // A real failure beside a kept file still fails the run.
    expect(importExitCode([degradedOutcome("Board.canvas", canvas, null, null), { status: "failed" }])).toBe(1);
  });
});

describe("a kept file's line gives no advice to keep it again", () => {
  it("the .canvas line: kept as a file, no --keep-raw or synap upload", () => {
    const line = attachmentLine(degradedOutcome("Board.canvas", canvas, null, null))!;
    expect(line.startsWith("Board.canvas: It was kept as a file; only its reading was skipped")).toBe(true);
    expect(line).not.toMatch(/--keep-raw|synap upload|nothing was created|failed/);
  });

  it("no reason's kept detail advises keeping the file, and the not-kept details still do", () => {
    const keepAdvice = /--keep-raw|synap upload|Keep the (original|bytes)|nothing was created/i;
    const reasons: Array<DegradedReason | undefined> = [
      "unsupported_type",
      "docx_empty",
      "pdf_scanned_needs_ocr",
      "vision_provider_not_configured",
      "transcription_provider_not_configured",
      "image_format_not_read",
      "is_empty_result",
      undefined,
      "a_reason_not_taught_yet" as DegradedReason,
    ];
    for (const reason of reasons) {
      const kept = degradedMessage({ ...canvas, degradedReason: reason });
      expect(kept, String(reason)).not.toMatch(keepAdvice);
    }
    expect(describeDegradedReason("unsupported_type").detail).toContain("--keep-raw");
    expect(describeDegradedReason("docx_empty").detail).toContain("--keep-raw");
  });
});
