/**
 * An attachment the pod already holds (finding 3ab4acb4, dogfood S1/S3,
 * 16 Dec 2026): `/capture/structure` answers no proposal and
 * `alreadyImported` (same bytes, imported before into this space). The CLI
 * said "read, nothing to create", the line of a file that holds nothing. It
 * now says the file is already in the pod; a file read with nothing in it
 * keeps its own line. Neither is a failure (exit 0).
 */
import { describe, it, expect } from "vitest";
import {
  attachmentLine,
  emptyStructureOutcome,
  importExitCode,
  importSummaryLines,
} from "../src/commands/import.js";

const already = {
  alreadyImported: {
    sessionId: "f46446b1-0000-4000-8000-000000000000",
    documentId: "e1ff667d-0000-4000-8000-000000000000",
    fileSha256: "391e9c46",
  },
};

describe("an attachment the pod already holds", () => {
  it("is said to be in the pod, not 'nothing to create'", () => {
    const o = emptyStructureOutcome("BUSINESS_MODEL.pdf", already, null, null);
    expect(o).toMatchObject({
      status: "already-imported",
      documentId: already.alreadyImported.documentId,
    });
    expect(attachmentLine(o)).toBe("BUSINESS_MODEL.pdf: already in your pod");
  });

  it("a file read with nothing to create keeps its own line", () => {
    const o = emptyStructureOutcome("empty.pdf", {}, null, null);
    expect(o.status).toBe("empty");
    expect(attachmentLine(o)).toBe("empty.pdf: read, nothing to create");
  });

  it("the summary counts them apart, and neither fails the run", () => {
    const outcomes = [
      emptyStructureOutcome("a.pdf", already, null, null),
      emptyStructureOutcome("b.png", already, null, null),
      emptyStructureOutcome("c.docx", {}, null, null),
    ];
    const text = importSummaryLines(outcomes, { podUrl: "https://pod.example" })
      .map((l) => l.text)
      .join("\n");
    expect(text).toContain("2 already in your pod");
    expect(text).toContain("1 read, nothing to create");
    expect(importExitCode(outcomes)).toBe(0);
  });
});
