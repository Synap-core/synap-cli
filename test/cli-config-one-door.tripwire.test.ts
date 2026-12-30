/**
 * Tripwire: `~/.synap/config.json` is changed only through `updateCliConfig`
 * (src/lib/cli-config.ts), which locks. A write anywhere else loses keys when
 * two programs overlap.
 *
 * Two rules over every source file: the path is spelled only in that module,
 * and a file that asks it for the path does not also write files, beyond the
 * counted writes to OTHER files below. Does not see a path built some other
 * way (e.g. `dir + "/config.json"` from a variable).
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./helpers/strip-comments.mjs";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const DOOR = "lib/cli-config.ts";

/** Writes to some other file, in a file that also names the CLI config. */
const OTHER_WRITES: Record<string, number> = {
  "commands/keys.ts": 1, // rotated-key.env, the fallback when config.json cannot be updated
  "lib/key-doctor.ts": 1, // a client's own config file, never config.json
};

const SPELLS_PATH = /(["']\.synap["']|\bCONFIG_DIR)\s*,\s*["']config\.json["']/;
const ASKS_FOR_PATH = /\bcliConfigFile\b/;
const WRITE = /\b(writeFileAtomic|writeSecretFile|writeSecretFileNoFollow|writeFileSync|writeFile|appendFileSync|renameSync|copyFileSync)\s*\(/g;

const sources = (fs.readdirSync(SRC, { recursive: true }) as string[])
  .map((f) => f.split(path.sep).join("/"))
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  .map((f) => ({ file: f, code: stripComments(fs.readFileSync(path.join(SRC, f), "utf8"), "ts") }));

describe("one door for config.json", () => {
  it("only the door spells the path", () => {
    expect(sources.filter((s) => SPELLS_PATH.test(s.code)).map((s) => s.file)).toEqual([DOOR]);
  });

  it("no file that names the config also writes, beyond the counted other files", () => {
    const users = sources.filter((s) => s.file !== DOOR && ASKS_FOR_PATH.test(s.code));
    expect(users.length).toBeGreaterThan(3); // non-vacuity
    const extra = users
      .map((s) => ({ file: s.file, writes: (s.code.match(WRITE) ?? []).length }))
      .filter((u) => u.writes !== (OTHER_WRITES[u.file] ?? 0));
    expect(extra).toEqual([]);
  });
});
