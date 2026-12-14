/**
 * The source id of a folder, where the disk itself matters:
 *  - it hashes the folder's ON-DISK name (`realpathSync.native`), so on a
 *    case-insensitive disk (macOS) `~/notes` and `~/Notes` are one id;
 *  - a folder that exists but cannot be read is SAID (and no id is sent),
 *    never swallowed.
 * node:fs is mocked so both hold on any test machine (the devbox disk is
 * case-sensitive).
 */
import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";

const fsState = vi.hoisted(() => ({ unreadable: new Set<string>() }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  // `realpathSync` (no .native) would keep the casing as typed: a test that
  // reaches it fails, which is the point.
  const realpathSync = Object.assign(
    (p: string) => p,
    { native: (p: string) => (p.toLowerCase() === "/users/a/notes" ? "/Users/a/Notes" : p) }
  );
  return {
    ...actual,
    realpathSync,
    existsSync: (p: string) => p.toLowerCase() === "/users/a/notes" || fsState.unreadable.has(p) || actual.existsSync(p),
    statSync: (p: string, ...rest: unknown[]) => {
      if (fsState.unreadable.has(p)) throw new Error("EACCES: permission denied");
      if (p.toLowerCase() === "/users/a/notes") return { isDirectory: () => true } as never;
      return (actual.statSync as (...a: unknown[]) => unknown)(p, ...rest) as never;
    },
  };
});

import { deriveSourceRootId, resolveSourceRootId } from "../src/commands/import.js";

const idOf = (canonical: string) =>
  `dir:${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;

describe("source id on a case-insensitive disk", () => {
  it("~/notes and ~/Notes are one folder, so one id (the on-disk name)", () => {
    expect(deriveSourceRootId("/Users/a/notes")).toBe(idOf("/Users/a/Notes"));
    expect(deriveSourceRootId("/Users/a/Notes")).toBe(idOf("/Users/a/Notes"));
  });
});

describe("a folder that cannot be read", () => {
  it("is said, and no id is sent", () => {
    fsState.unreadable.add("/locked/vault");
    const said: string[] = [];
    expect(resolveSourceRootId(["/locked/vault"], undefined, (m) => said.push(m))).toBeUndefined();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Could not read the folder /locked/vault (EACCES: permission denied)");
    expect(said[0]).toContain("--source-id");
  });

  it("a readable folder says nothing", () => {
    const said: string[] = [];
    expect(resolveSourceRootId(["/Users/a/notes"], undefined, (m) => said.push(m))).toBe(idOf("/Users/a/Notes"));
    expect(said).toEqual([]);
  });
});
