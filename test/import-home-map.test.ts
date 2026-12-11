import { describe, it, expect } from "vitest";
import { parseHomeMap, homeForPath } from "../src/commands/import.js";

describe("parseHomeMap", () => {
  it("parses comma-separated pathSubstring=workspace pairs", () => {
    expect(parseHomeMap("Projects=Builder,Posts=Content OS")).toEqual([
      { pathSubstring: "Projects", workspace: "Builder" },
      { pathSubstring: "Posts", workspace: "Content OS" },
    ]);
  });

  it("trims whitespace around keys and values", () => {
    expect(parseHomeMap("  Projects = Builder , Notes=Second Brain  ")).toEqual([
      { pathSubstring: "Projects", workspace: "Builder" },
      { pathSubstring: "Notes", workspace: "Second Brain" },
    ]);
  });

  it("rejects empty / malformed entries", () => {
    expect(() => parseHomeMap("")).toThrow(/Empty --home-map/);
    expect(() => parseHomeMap("Projects")).toThrow(/Invalid --home-map/);
    expect(() => parseHomeMap("=Builder")).toThrow(/Invalid --home-map/);
    expect(() => parseHomeMap("Projects=")).toThrow(/Invalid --home-map/);
  });
});

describe("homeForPath", () => {
  // Paths are never rewritten any more: a match gives the file its own space
  // (the import item's workspaceId), see test/import-item-homes.test.ts.
  const map = [
    { pathSubstring: "Projects", workspaceId: "ws-builder", workspaceName: "Builder" },
    { pathSubstring: "Posts", workspaceId: "ws-content", workspaceName: "Content OS" },
  ];

  it("matches a path containing the substring (case-insensitive)", () => {
    expect(homeForPath("5. Projects/foo.md", map)?.workspaceId).toBe("ws-builder");
    expect(homeForPath("posts/draft.md", map)?.workspaceId).toBe("ws-content");
  });

  it("leaves unmatched paths without a home", () => {
    expect(homeForPath("misc/note.md", map)).toBeUndefined();
  });

  it("uses first matching pair", () => {
    const overlapping = [
      { pathSubstring: "Project", workspaceId: "ws-short", workspaceName: "Short" },
      { pathSubstring: "Projects", workspaceId: "ws-builder", workspaceName: "Builder" },
    ];
    // "Projects" contains "Project" — first match wins.
    expect(homeForPath("Projects/x.md", overlapping)?.workspaceId).toBe("ws-short");
  });
});
