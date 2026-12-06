/**
 * GUARD — what ships publicly with the recorder carries no person's name and no internal pod ids.
 *
 * Scanned (derived, so a new file joins by existing): every file under `native/` (the app's source and tests, the
 * screen library engine and its tests: the release assets are built from these) and the release scripts
 * (`scripts/recorder-catalog-bump.mjs`, `.github/workflows/recorder.yml`).
 *
 * Refused:
 * - the known personal names (the founder's first and last name, the machine names it produced);
 * - an internal id in prose: "plan|wave|lane|session|decision|proposal|document|entity|room" followed by 8 hex
 *   characters, and any full uuid except the obviously fake ones tests use (starting `00000000-`).
 *
 * Does NOT see: a name it does not list, an id written without one of those words (a bare 8-hex token is allowed:
 * timestamps and nonces look like one), a binary file's content (none is checked in), or what the CI runner adds.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const NAMES = /antoine|servant|d['’]antoine/i;
const PROSE_ID = /\b(?:plan|wave|lane|session|decision|proposal|document|entity|room)\s+[0-9a-f]{8}\b/i;
const UUID = /\b(?!00000000-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === ".build" || e.name === "build" || e.name === "__pycache__" || e.name === "node_modules") return [];
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

export function findLeaks(text: string): string[] {
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const [what, re] of [["a personal name", NAMES], ["an internal id", PROSE_ID], ["a pod uuid", UUID]] as const) {
      const m = re.exec(line);
      if (m) out.push(`${i + 1}: ${what} (${m[0]})`);
    }
  });
  return out;
}

describe("the recorder's public files carry no personal name and no internal pod id", () => {
  const files = [...walk(path.join(ROOT, "native")), path.join(ROOT, "scripts", "recorder-catalog-bump.mjs"), path.join(ROOT, ".github", "workflows", "recorder.yml")];

  it("sees the files it guards (non-vacuity) and still catches a sample of each", () => {
    expect(files.length).toBeGreaterThanOrEqual(12);
    expect(files.some((f) => f.endsWith(path.join("native", "screenlib", "screenlib")))).toBe(true);
    expect(files.some((f) => f.endsWith("CoreTests.swift"))).toBe(true);
    expect(findLeaks('device: "MacBook Pro d’Antoine"')).toHaveLength(1);
    expect(findLeaks("the screen recorder wave 165be02d, lane L3")).toHaveLength(1);
    expect(findLeaks("id 1a2b3c4d-1111-2222-3333-444455556666")).toHaveLength(1);
    expect(findLeaks('let library = "00000000-0000-4000-8000-000000000001"; nonce 20261203T182011123Z')).toEqual([]);
  });

  it.each(files.map((f) => [path.relative(ROOT, f), f] as const))("%s", (_rel, f) => {
    expect(findLeaks(fs.readFileSync(f, "utf8"))).toEqual([]);
  });
});
