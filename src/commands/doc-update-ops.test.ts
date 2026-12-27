import { describe, expect, it } from "vitest";
import { docUpdateOps } from "./doc.js";

describe("synap doc update: targeted edits", () => {
  it("turns paired --replace/--with into replace_text ops, in order", () => {
    expect(
      docUpdateOps({ replace: ["Friday", "red"], with: ["Monday", ""] }, undefined)
    ).toEqual([
      { op: "replace_text", old: "Friday", new: "Monday" },
      { op: "replace_text", old: "red", new: "" },
    ]);
  });

  it("turns --block into one replace_block op", () => {
    expect(docUpdateOps({ block: "summary" }, "<p>ok</p>")).toEqual([
      { op: "replace_block", blockId: "summary", html: "<p>ok</p>" },
    ]);
  });

  it("leaves a plain --file as a whole-body replace", () => {
    expect(docUpdateOps({ file: "notes.md" }, "# Notes")).toBeNull();
  });

  it("refuses a combination that would drop part of the request", () => {
    expect(() => docUpdateOps({ replace: ["a"] }, undefined)).toThrow(/--with/);
    expect(() =>
      docUpdateOps({ replace: ["a"], with: ["b"], file: "x.md" }, undefined)
    ).toThrow(/--file/);
    expect(() =>
      docUpdateOps({ section: "s", sectionTitle: "S", block: "b" }, "x")
    ).toThrow(/not both/);
  });
});
