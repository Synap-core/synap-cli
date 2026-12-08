/**
 * `settingArgument`, `fillComputerText`, `expandHome` and `loginItemName` have
 * ONE definition: `@synap-core/types/capability-manifest/{settings,computer}.ts`
 * (backend#1592). Until a types release carries them, the runner ports them
 * (src/lib/host/tool-settings.ts); this test runs the same fixtures through
 * BOTH whenever the backend source is checked out beside this repo (CI checks
 * out Synap-core/backend as ../synap-backend) and requires the same text, or
 * the same refusal, for each. It skips, and says so, while that source does
 * not have them yet (backend#1592 unmerged). HOST_SETTINGS_SOURCE=<dir>
 * points it at another `capability-manifest` folder.
 *
 * What it proves is SAMENESS on these fixtures, not correctness: the port's
 * own rules are asserted in host-tool-setup.test.ts and host-login-item.test.ts.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as port from "../src/lib/host/tool-settings.js";

const dir = process.env.HOST_SETTINGS_SOURCE ?? path.resolve(__dirname, "../../synap-backend/packages/types/src/capability-manifest");
const settingsSrc = path.join(dir, "settings.ts");
const computerSrc = path.join(dir, "computer.ts");
const present = fs.existsSync(settingsSrc) && fs.existsSync(computerSrc) && /export function fillComputerText/.test(fs.readFileSync(computerSrc, "utf8"));
if (!present) {
  // On CI the backend is checked out beside this repo and has #1592: a missing source is a broken gate, never a skip.
  if (process.env.CI) throw new Error(`host-tool-settings parity: ${dir} has no settings.ts / fillComputerText on CI: the backend checkout is missing`);
  console.warn(`host-tool-settings parity: ${dir} has no settings.ts / fillComputerText: skipped`);
}

const DECL = {
  version: 2,
  fields: [
    { key: "storage", label: "Storage", type: "folder", required: true },
    { key: "home2", label: "Home", type: "folder", default: "{home}" },
    { key: "mode", label: "Mode", type: "choice", default: "all" },
    { key: "limit", label: "Limit", type: "number", default: 5000 },
    { key: "on", label: "On", type: "boolean", default: false },
    { key: "note", label: "Note", type: "text" },
    { key: "apps", label: "Apps", type: "list", items: { type: "choice" } },
  ],
};
const PLACEHOLDERS = { home: "/Users/p", tools: "/Users/p/.synap/tools/opt", brewPrefix: "/opt/homebrew", models: "/m" };

/** [label, the text to fill, the settings values, home override]. */
const CASES: Array<[string, string, Record<string, unknown>, string | undefined]> = [
  ["a folder in ~", "{setting:storage}", { storage: "~/Movies/Synap" }, undefined],
  ["a folder in {home}", "{setting:storage}", { storage: "{home}/Rec" }, undefined],
  ["~ alone", "{setting:storage}", { storage: "~" }, undefined],
  ["a default {home}", "{setting:home2}", {}, undefined],
  ["home with a trailing slash", "{setting:storage}", { storage: "~/x" }, "/Users/p/"],
  ["home is /", "{setting:storage}", { storage: "~/x" }, "/"],
  ["an absolute folder", "{setting:storage}", { storage: "/Volumes/Rec & Co/clips" }, undefined],
  ["a choice default", "--mode={setting:mode}", {}, undefined],
  ["a number default", "{setting:limit}", {}, undefined],
  ["a boolean", "{setting:on}", { on: true }, undefined],
  ["mixed with computer placeholders", "{tools}/x/{setting:mode}/{brewPrefix}", { mode: "buffer" }, undefined],
  ["a value holding a placeholder is not filled again", "{setting:storage}", { storage: "/x/{tools}" }, undefined],
  ["refused: a newline", "{setting:storage}", { storage: "/x\nExecStartPre=/bin/evil" }, undefined],
  ["refused: a tab in text", "{setting:note}", { note: "a\tb" }, undefined],
  ["refused: DEL", "{setting:note}", { note: "a\u007fb" }, undefined],
  ["refused: a leading -", "{setting:mode}", { mode: "--evil" }, undefined],
  ["refused: a negative number reads as an option", "{setting:limit}", { limit: -1 }, undefined],
  ["refused: no value", "{setting:note}", {}, undefined],
  ["refused: a list", "{setting:apps}", { apps: ["a"] }, undefined],
  ["refused: undeclared", "{setting:nope}", {}, undefined],
  ["refused: an unknown computer placeholder", "{workdir}/x", {}, undefined],
  ["refused: an object value", "{setting:note}", { note: { a: 1 } }, undefined],
];

const outcome = (fn: () => unknown) => {
  try {
    return { ok: fn() };
  } catch (err) {
    return { error: (err as Error).message };
  }
};

describe.skipIf(!present)("tool settings port = @synap-core/types/capability-manifest (backend#1592)", () => {
  it("fillComputerText: the same text, or the same refusal, for every fixture", async () => {
    const backend = (await import(computerSrc)) as { fillComputerText: typeof port.fillComputerText };
    let refusals = 0;
    for (const [label, text, values, home] of CASES) {
      const c = { placeholders: PLACEHOLDERS, settings: { declaration: DECL, values, ...(home ? { home } : {}) } };
      const mine = outcome(() => port.fillComputerText(text, c));
      const theirs = outcome(() => backend.fillComputerText(text, c as never));
      expect(mine, label).toEqual(theirs);
      if ("error" in mine) refusals += 1;
    }
    expect(refusals).toBeGreaterThanOrEqual(8);
    expect(CASES.length - refusals).toBeGreaterThanOrEqual(8);
  });

  it("settingArgument with no home: a folder in the home folder is refused alike", async () => {
    const backend = (await import(settingsSrc)) as { settingArgument: typeof port.settingArgument };
    const c = { declaration: DECL, values: { storage: "~/x" } };
    expect(outcome(() => port.settingArgument("storage", c))).toEqual(outcome(() => backend.settingArgument("storage", c as never)));
    expect(outcome(() => port.settingArgument("storage", c))).toHaveProperty("error");
  });

  it("expandHome and loginItemName", async () => {
    const s = (await import(settingsSrc)) as { expandHome: typeof port.expandHome };
    const c = (await import(computerSrc)) as { loginItemName: typeof port.loginItemName };
    for (const [p, h] of [["~", "/h"], ["~/a", "/h/"], ["{home}", "/"], ["{home}/a", "/"], ["/abs", "/h"], ["~x", "/h"]] as const) {
      expect(port.expandHome(p, h), `${p} ${h}`).toBe(s.expandHome(p, h));
    }
    for (const k of ["screen-recorder", "media-ffmpeg", "Bad Key", "a", "x".repeat(120), "a..b"]) expect(port.loginItemName(k), k).toBe(c.loginItemName(k));
  });

  it("folderPathProblem: the same answer for every folder value", async () => {
    const backend = (await import(settingsSrc)) as { folderPathProblem: typeof port.folderPathProblem };
    for (const v of ["/Volumes/Rec", "~/x", "{home}/x", "~", "~/", "/", "/Users", "/Users/", "/home", "C:\\", "C:\\x", "x/y", "~/../etc", "/a/..", "/a\nb", "", 3, "/".repeat(2000)])
      expect(port.folderPathProblem(v), String(v)).toBe(backend.folderPathProblem(v));
  });

  it("locationPathProblem (backend#1680): the same answer for every folder and system", async () => {
    const backend = (await import(settingsSrc)) as { locationPathProblem?: typeof port.locationPathProblem; LOCATION_SYSTEM_FOLDERS?: unknown };
    if (!backend.locationPathProblem) {
      // Not on the backend's main until backend#1680 lands: said, then nothing compared.
      console.warn("host-tool-settings parity: the backend has no locationPathProblem yet (backend#1680)");
      return;
    }
    expect(port.LOCATION_SYSTEM_FOLDERS).toEqual(backend.LOCATION_SYSTEM_FOLDERS);
    const paths = ["/data/screen-library", "/Volumes/T7", "/Volumes/T7/clips", "/volumes/t7", "/Users/me", "/users/me/x", "/home/me", "/home/me/x",
      "/mnt/nas", "/mnt/nas/x", "/media/u", "/media/u/disk", "/media/u/disk/x", "/root", "/root/x", "/etc/x", "/var/lib/x", "/var/data/x",
      "/private/var/x", "/Library/x", "/library/x", "/tmp/x", "/a/./b", "/a/../b", "~/x", "{home}/x", "/", "x/y", "", 3, "/a\nb", "/data/"];
    for (const sys of ["darwin", "linux", "win32", "", null, undefined])
      for (const p of paths) expect(port.locationPathProblem(p, sys), `${String(p)} on ${String(sys)}`).toBe(backend.locationPathProblem(p, sys));
  });

  it("the constants the runner relies on are the contract's", async () => {
    const s = (await import(settingsSrc)) as Record<string, unknown>;
    const c = (await import(computerSrc)) as Record<string, unknown>;
    expect(String(port.SETTING_CONTROL_CHARS)).toBe(String(s.SETTING_CONTROL_CHARS));
    expect([...port.SCALAR_SETTING_TYPES]).toEqual(s.SCALAR_SETTING_TYPES);
    expect([...port.COMPUTER_PLACEHOLDERS]).toEqual(c.COMPUTER_PLACEHOLDERS);
    expect(String(port.LOGIN_ITEM_NAME)).toBe(String(c.LOGIN_ITEM_NAME));
    expect(port.LOGIN_ITEM_PREFIX).toBe(c.LOGIN_ITEM_PREFIX);
    expect([...port.LOGIN_ITEM_RESTARTS]).toEqual(c.LOGIN_ITEM_RESTARTS);
    expect([...port.LOGIN_ITEM_REFUSED_PLACEHOLDERS]).toEqual(c.LOGIN_ITEM_REFUSED_PLACEHOLDERS);
    expect([...port.LOGIN_ITEM_OSES]).toEqual(c.LOGIN_ITEM_OSES);
    expect([...port.TOO_BROAD_FOLDERS]).toEqual(s.TOO_BROAD_FOLDERS);
    expect(port.SETTING_FOLDER_MAX).toBe(s.SETTING_FOLDER_MAX);
  });

  it("the escaping and marker rules the runner implements are the ones the contract writes down", () => {
    // The doc comment as one line of words (its lines wrap anywhere).
    const doc = fs.readFileSync(computerSrc, "utf8").replace(/\n\s*\*\s*/g, " ");
    expect(doc).toMatch(/plist key `SynapManaged` = true/);
    expect(doc).toMatch(/# synap-managed: <capabilityKey>/);
    expect(doc).toMatch(/every `%` written `%%`/);
    expect(doc).toMatch(/every `\$` written `\$\$`/);
    expect(doc).toMatch(/launchctl bootstrap gui\/<uid>/);
    expect(doc).toMatch(/systemctl --user enable --now/);
  });
});

// The port's own rules, checked here too: the table above is skipped where the backend source is absent.
describe("tool settings port: its own rules", () => {
  const c = (values: Record<string, unknown>, home?: string) => ({ placeholders: PLACEHOLDERS, settings: { declaration: DECL, values, ...(home ? { home } : {}) } });
  it("expands ~ and {home} with this computer's home, once", () => {
    expect(port.fillComputerText("{setting:storage}", c({ storage: "~/Movies" }))).toBe("/Users/p/Movies");
    expect(port.fillComputerText("{setting:storage}", c({ storage: "{home}/R" }))).toBe("/Users/p/R");
    expect(port.fillComputerText("{setting:storage}", c({ storage: "/x/{tools}" }))).toBe("/x/{tools}");
  });
  it("refuses a control character and a leading -", () => {
    expect(() => port.fillComputerText("{setting:storage}", c({ storage: "/x\ny" }))).toThrow(/control character/);
    expect(() => port.fillComputerText("{setting:mode}", c({ mode: "-x" }))).toThrow(/starts with "-"/);
    expect(() => port.fillComputerText("{setting:limit}", c({ limit: -5 }))).toThrow(/starts with "-"/);
  });
});
