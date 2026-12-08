/**
 * What a tool needs on this computer beyond its program (backend#1592): the
 * settings file, the `{setting:<key>}` fill, the folders, the tool's own
 * state. The login item's own rules are in host-login-item.test.ts; the job
 * end to end (lease → finish) in host-runner.test.ts.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProcessResult } from "../src/lib/host/tool.js";
import {
  applyToolSetup,
  hasToolSetup,
  locationsFileOf,
  normalizeSince,
  planToolSetup,
  prepareFolder,
  readToolState,
  removeToolFiles,
  settingsFileOf,
  stateFileOf,
  STATE_FILE_MAX_BYTES,
  verifyToolSetup,
  volumeRoot,
  type ToolSetupContext,
  type ToolSetupInput,
} from "../src/lib/host/tool-setup.js";
import { readSettingsDeclaration, ToolBlockError } from "../src/lib/host/tool-settings.js";
import type { FinishStep } from "../src/lib/host/wire.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "synap-tool-setup-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

/** The recorder as backend#1592's fixture declares it (screen-recorder.computer.json), trimmed to what the runner reads. */
const recorder = (over: Record<string, unknown> = {}) => ({
  placement: { runsOn: ["computer"], platforms: [{ os: "darwin" }] },
  install: { darwin: { steps: [{ kind: "brew", package: "x" }], bins: { recorder: "{tools}/recorder/SynapRecorder" } } },
  verify: { darwin: { command: ["{tools}/recorder/SynapRecorder", "--version"] } },
  permissions: { filesystem: [{ path: "{setting:storage}", access: "rw" }, { path: "{workdir}", access: "rw" }], devices: ["screen"] },
  loginItem: { darwin: { program: "recorder", args: ["--spool", "{setting:storage}", "--mode", "{setting:mode}"] } },
  settings: {
    version: 2,
    fields: [
      { key: "apps", label: "Apps to record", type: "list", items: { type: "choice" }, choicesFrom: { recipe: "list-apps" } },
      { key: "storage", label: "Storage folder", type: "folder", required: true },
      { key: "mode", label: "Mode", type: "choice", options: [{ value: "all" }, { value: "buffer" }], default: "all" },
      { key: "spoolLimitMb", label: "Local spool limit (MB)", type: "number", default: 5000 },
    ],
  },
  ...over,
});

const ctx = (over: Partial<ToolSetupContext> = {}): ToolSetupContext => ({
  os: "darwin",
  values: { home, tools: path.join(home, ".synap", "tools", "opt"), brewPrefix: "/opt/homebrew", models: path.join(home, "m"), workdir: path.join(home, "w") },
  run: async (): Promise<ProcessResult> => ({ exitCode: 113, stdout: "", stderr: "Could not find service" }),
  uid: 501,
  freeMb: () => 2867,
  ...over,
});

const input = (settings: Record<string, unknown>, over: Partial<ToolSetupInput> = {}): ToolSetupInput => ({
  capabilityKey: "screen-recorder",
  manifest: recorder(),
  settings,
  settingsVersion: 2,
  ...over,
});

describe("the settings file: {tools}/<capabilityKey>/settings.json", () => {
  it("is { version, values } as approved, mode 0600, written whole (no temp file left)", async () => {
    const c = ctx();
    const values = { apps: ["com.apple.Safari"], storage: "~/Movies/Synap", mode: "buffer", spoolLimitMb: 800 };
    const plan = planToolSetup(input(values), c);
    const steps: FinishStep[] = [];
    // The program the login item names, as the install would have put it there.
    fs.mkdirSync(path.join(c.values.tools!, "recorder"), { recursive: true });
    fs.writeFileSync(path.join(c.values.tools!, "recorder", "SynapRecorder"), "");
    const sys = launchd();
    await applyToolSetup(plan, { ...c, run: sys.run }, steps);
    const file = settingsFileOf(c.values, "screen-recorder");
    expect(file).toBe(path.join(home, ".synap", "tools", "opt", "screen-recorder", "settings.json"));
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ version: 2, values });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp"))).toEqual([]);
    // Folders first, then the settings, then the login item: the program starts with its settings in place.
    expect(steps.map((s) => s.name)).toEqual(["folder: storage", "settings: write settings.json", "login item live.synap.tool.screen-recorder"]);
    expect(steps.every((s) => s.ok)).toBe(true);
  });
  it("the version is the lease's; a lease from an older pod falls back to the manifest's (1 when unstated)", () => {
    const dir = path.join(home, "y");
    expect(planToolSetup(input({ storage: dir }, { settingsVersion: undefined }), ctx()).settingsBody?.version).toBe(2);
    const m = recorder();
    delete (m.settings as { version?: number }).version;
    expect(planToolSetup(input({ storage: dir }, { manifest: m, settingsVersion: undefined }), ctx()).settingsBody?.version).toBe(1);
  });
  it("no settings declared: no file, and a stale one is removed", async () => {
    const c = ctx();
    const file = settingsFileOf(c.values, "screen-recorder");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}");
    const m = recorder({ settings: undefined, loginItem: undefined, permissions: undefined });
    const plan = planToolSetup(input({}, { manifest: m, settingsVersion: null }), c);
    expect(plan.settingsBody).toBeNull();
    const steps: FinishStep[] = [];
    await applyToolSetup(plan, c, steps);
    expect(fs.existsSync(file)).toBe(false);
  });
  it("is written only when its content changed (a verify does not rewrite an unchanged file)", async () => {
    const c = ctx();
    const m = recorder({ loginItem: undefined });
    const dir = path.join(home, "Rec");
    const once: FinishStep[] = [];
    await applyToolSetup(planToolSetup(input({ storage: dir }, { manifest: m }), c), c, once);
    const again: FinishStep[] = [];
    await verifyToolSetup(planToolSetup(input({ storage: dir }, { manifest: m }), c), c, again);
    expect(once.map((x) => x.name)).toContain("settings: write settings.json");
    expect(again.map((x) => x.name)).not.toContain("settings: write settings.json");
    const changed: FinishStep[] = [];
    await verifyToolSetup(planToolSetup(input({ storage: dir, mode: "buffer" }, { manifest: m }), c), c, changed);
    expect(changed.map((x) => x.name)).toContain("settings: write settings.json");
  });
  it("an update whose manifest dropped both blocks still has work: the files of the earlier version are on disk", () => {
    const c = ctx();
    const bare = { manifest: recorder({ settings: undefined, loginItem: undefined, permissions: undefined }) };
    expect(hasToolSetup(input({}, bare), c)).toBe(false);
    const f = settingsFileOf(c.values, "screen-recorder");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "{}");
    expect(hasToolSetup(input({}, bare), c)).toBe(true);
  });
  it("removed with the tool, with the tool's state file", () => {
    const c = ctx();
    for (const f of [settingsFileOf(c.values, "screen-recorder"), stateFileOf(c.values, "screen-recorder")]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "{}");
    }
    const steps: FinishStep[] = [];
    removeToolFiles(input({}), c, steps);
    expect(fs.existsSync(settingsFileOf(c.values, "screen-recorder"))).toBe(false);
    expect(fs.existsSync(stateFileOf(c.values, "screen-recorder"))).toBe(false);
    expect(steps).toHaveLength(2);
  });
});

describe("the locations file: {tools}/<capabilityKey>/locations.json (backend#1680)", () => {
  const LOC = { computerId: "c-devbox", computerName: "devbox", path: "/data/screen-library", location: "devbox:/data/screen-library", libraryId: "lib-1" };
  const m = () => recorder({ loginItem: undefined });

  it("is the lease's locations, each entry's contract fields only, mode 0600, written whole after the settings", async () => {
    const c = ctx();
    const steps: FinishStep[] = [];
    const extra = { ...LOC, secret: "never written" } as typeof LOC;
    await applyToolSetup(planToolSetup(input({ storage: path.join(home, "Rec") }, { manifest: m(), locations: { storeOn: extra } }), c), c, steps);
    const file = locationsFileOf(c.values, "screen-recorder");
    expect(file).toBe(path.join(home, ".synap", "tools", "opt", "screen-recorder", "locations.json"));
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ storeOn: LOC });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(steps.map((x) => x.name)).toEqual(["folder: storage", "settings: write settings.json", "settings: write locations.json"]);
  });

  it("is rewritten only when it changed (a renamed computer, a library made since), and removed when the lease names none", async () => {
    const c = ctx();
    const dir = path.join(home, "Rec");
    const file = locationsFileOf(c.values, "screen-recorder");
    await applyToolSetup(planToolSetup(input({ storage: dir }, { manifest: m(), locations: { storeOn: { ...LOC, libraryId: null } } }), c), c, []);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).storeOn.libraryId).toBeNull();
    const same: FinishStep[] = [];
    await verifyToolSetup(planToolSetup(input({ storage: dir }, { manifest: m(), locations: { storeOn: { ...LOC, libraryId: null } } }), c), c, same);
    expect(same.map((x) => x.name)).not.toContain("settings: write locations.json");
    const made: FinishStep[] = [];
    await verifyToolSetup(planToolSetup(input({ storage: dir }, { manifest: m(), locations: { storeOn: LOC } }), c), c, made);
    expect(made.map((x) => x.name)).toContain("settings: write locations.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).storeOn.libraryId).toBe("lib-1");
    const gone: FinishStep[] = [];
    await verifyToolSetup(planToolSetup(input({ storage: dir }, { manifest: m() }), c), c, gone);
    expect(gone.map((x) => x.name)).toContain("settings: remove locations.json (no location)");
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a stale locations file alone is work to do (an update that dropped every block)", () => {
    const c = ctx();
    const bare = { manifest: recorder({ settings: undefined, loginItem: undefined, permissions: undefined }) };
    expect(hasToolSetup(input({}, bare), c)).toBe(false);
    expect(hasToolSetup(input({}, { ...bare, locations: { storeOn: LOC } }), c)).toBe(true);
    const f = locationsFileOf(c.values, "screen-recorder");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "{}");
    expect(hasToolSetup(input({}, bare), c)).toBe(true);
  });

  it("an entry the runner cannot read is refused before anything runs, never written half", () => {
    const c = ctx();
    for (const bad of [{ storeOn: { ...LOC, path: 3 } }, { storeOn: null }, { "bad key!": LOC }, { storeOn: { ...LOC, libraryId: 7 } }]) {
      expect(() => planToolSetup(input({ storage: path.join(home, "R") }, { manifest: m(), locations: bad as never }), c), JSON.stringify(bad)).toThrow(/refused/);
    }
    expect(fs.existsSync(locationsFileOf(c.values, "screen-recorder"))).toBe(false);
  });

  it("removed with the tool", () => {
    const c = ctx();
    const f = locationsFileOf(c.values, "screen-recorder");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "{}");
    const steps: FinishStep[] = [];
    removeToolFiles(input({}), c, steps);
    expect(fs.existsSync(f)).toBe(false);
    expect(steps.map((x) => x.name)).toEqual(["remove locations.json"]);
  });
});

describe("{setting:<key>} is filled only through fillComputerText, before anything runs", () => {
  it("a folder setting: ~ and {home} expanded with this computer's home", () => {
    expect(planToolSetup(input({ storage: "~/Movies/Synap" }), ctx()).folders).toEqual([
      { path: path.join(home, "Movies", "Synap"), setting: "storage", access: "rw" },
    ]);
    expect(planToolSetup(input({ storage: "{home}/Rec" }), ctx()).folders[0]!.path).toBe(path.join(home, "Rec"));
    expect(planToolSetup(input({ storage: path.join(home, "Rec") }), ctx()).loginItem?.argv).toEqual([
      path.join(home, ".synap", "tools", "opt", "recorder", "SynapRecorder"),
      "--spool",
      path.join(home, "Rec"),
      "--mode",
      "all",
    ]);
  });
  it("a filesystem path that names no setting is not the runner's to make ({workdir})", () => {
    expect(planToolSetup(input({ storage: path.join(home, "y") }), ctx()).folders.map((f) => f.setting)).toEqual(["storage"]);
  });
  it("refuses a control character, a leading -, and a required setting with no value", () => {
    expect(() => planToolSetup(input({ storage: "/x\ny" }), ctx())).toThrow(/control character/);
    expect(() => planToolSetup(input({ storage: path.join(home, "x"), mode: "-rf" }), ctx())).toThrow(/starts with "-"/);
    expect(() => planToolSetup(input({}), ctx())).toThrow(/no value for the setting storage/);
  });
  it("re-checks folder values against the contract's folder rules: a .. segment, a whole disk or home folder", () => {
    expect(() => planToolSetup(input({ storage: "~/../../etc" }), ctx())).toThrow(/no \.\. segment/);
    for (const v of ["/", "~", "{home}", "/Users", "/home", "~/"]) expect(() => planToolSetup(input({ storage: v }), ctx()), v).toThrow(/not the whole of it/);
    expect(() => planToolSetup(input({ storage: "relative/x" }), ctx())).toThrow(/absolute folder path/);
  });
  it("refuses, BEFORE any step, a folder on a disk that is not connected or that cannot be created", () => {
    expect(() => planToolSetup(input({ storage: "/Volumes/synap-test-not-connected-0b7e/clips" }), ctx())).toThrow(/not connected/);
    expect(fs.existsSync("/Volumes/synap-test-not-connected-0b7e")).toBe(false);
    const f = path.join(home, "a-file");
    fs.writeFileSync(f, "");
    expect(() => planToolSetup(input({ storage: f }), ctx())).toThrow(/is a file/);
    expect(() => planToolSetup(input({ storage: path.join(f, "under") }), ctx())).toThrow(/cannot be created/);
  });
  it("refuses a block it cannot read (never read as none): a declared login item name, a broken settings block", () => {
    const named = recorder({ loginItem: { darwin: { name: "com.apple.Finder", program: "recorder" } } });
    expect(() => planToolSetup(input({ storage: path.join(home, "x") }, { manifest: named }), ctx())).toThrow(ToolBlockError);
    expect(() => readSettingsDeclaration({ settings: { fields: "storage" } })).toThrow(ToolBlockError);
  });
});

describe("folders", () => {
  it("a missing folder is created 0700, proven writable, its free space said", async () => {
    const dir = path.join(home, "Movies", "Synap");
    const steps: FinishStep[] = [];
    const plan = planToolSetup(input({ storage: dir }, { manifest: recorder({ loginItem: undefined }) }), ctx());
    await applyToolSetup(plan, ctx(), steps);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(steps[0]).toMatchObject({ name: "folder: storage", ok: true, detail: `${dir}: created, writable, 2.8 GB free` });
  });
  it("an existing folder is kept as it is", () => {
    const dir = path.join(home, "kept");
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    expect(prepareFolder(dir, () => 10_240)).toEqual({ created: false, freeMb: 10_240 });
    expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
  });
  it("a folder on a disk that is not connected is never made on the startup disk", () => {
    expect(volumeRoot("/Volumes/Rec Disk/clips")).toBe("/Volumes/Rec Disk");
    expect(volumeRoot("/media/p/usb/clips")).toBe("/media/p/usb");
    expect(volumeRoot(path.join(home, "x"))).toBeNull();
    expect(() => prepareFolder("/Volumes/synap-test-not-connected-0b7e/clips")).toThrow(/not connected/);
    expect(fs.existsSync("/Volumes/synap-test-not-connected-0b7e")).toBe(false);
  });
  it.skipIf(process.getuid?.() === 0)("a folder that cannot be written fails, saying so", () => {
    const dir = path.join(home, "ro");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o500);
    try {
      expect(() => prepareFolder(dir)).toThrow(/not writable/);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
  it("a file where the folder should be fails", () => {
    const f = path.join(home, "file");
    fs.writeFileSync(f, "");
    expect(() => prepareFolder(f)).toThrow(/is a file/);
  });
  it("the write check creates a randomly named file exclusively (wx) and leaves nothing", () => {
    const dir = path.join(home, "probe");
    fs.mkdirSync(dir);
    // A file planted at a predictable probe name is never written through.
    fs.writeFileSync(path.join(dir, `.synap-write-check-${process.pid}`), "keep");
    prepareFolder(dir, () => 1);
    expect(fs.readdirSync(dir)).toEqual([`.synap-write-check-${process.pid}`]);
    expect(fs.readFileSync(path.join(dir, `.synap-write-check-${process.pid}`), "utf8")).toBe("keep");
  });
  it("an `r` folder: must exist and be readable, is never created or written", async () => {
    const m = recorder({ permissions: { filesystem: [{ path: "{setting:storage}", access: "r" }] }, loginItem: undefined });
    const missing = path.join(home, "library");
    expect(() => planToolSetup(input({ storage: missing }, { manifest: m }), ctx())).toThrow(/does not exist: the tool reads it/);
    expect(fs.existsSync(missing)).toBe(false);
    fs.mkdirSync(missing, { mode: 0o500 });
    try {
      const plan = planToolSetup(input({ storage: missing }, { manifest: m }), ctx());
      expect(plan.folders).toEqual([{ path: missing, setting: "storage", access: "r" }]);
      const steps: FinishStep[] = [];
      await applyToolSetup(plan, ctx(), steps);
      expect(steps[0]).toMatchObject({ name: "folder: storage", ok: true, detail: `${missing}: there, readable, 2.8 GB free` });
      expect(fs.readdirSync(missing)).toEqual([]);
    } finally {
      fs.chmodSync(missing, 0o700);
    }
  });
});

describe("the tool's own state: {tools}/<capabilityKey>/state.json", () => {
  const write = (body: unknown) => {
    const f = stateFileOf(ctx().values, "screen-recorder");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
    return f;
  };
  it("is sent as the tool wrote it: state, reason, since", () => {
    const f = write({ state: "stopped", reason: "only 2.8 GB free", since: "2026-12-05T01:00:00.000Z" });
    expect(readToolState(f)).toEqual({ state: { state: "stopped", reason: "only 2.8 GB free", since: "2026-12-05T01:00:00.000Z" } });
    // The pod's schema reads ONE form: the tool's since is sent normalised to UTC.
    expect(readToolState(write({ state: "running", since: "2026-12-05T03:00:00+0200" })).state?.since).toBe("2026-12-05T01:00:00.000Z");
  });
  it("no file: nothing sent; a file written before the program was (re)started: nothing sent", () => {
    expect(readToolState(path.join(home, "none.json"))).toEqual({});
    const f = write({ state: "stopped", reason: "old" });
    expect(readToolState(f, Date.now() + 60_000)).toEqual({});
  });
  it("a state the pod does not know, or not JSON, is not sent and says why", () => {
    expect(readToolState(write({ state: "sleeping" })).state).toBeUndefined();
    expect(readToolState(write({ state: "sleeping" })).problem).toMatch(/not one of running, paused, stopped/);
    expect(readToolState(write("{oops")).problem).toMatch(/not JSON/);
  });
  it("a since without an offset is dropped (the pod would refuse the whole finish); a long reason is cut to the pod's 300", () => {
    const r = readToolState(write({ state: "paused", since: "2026-12-05 01:00", reason: "x".repeat(400) }));
    expect(r.state).toEqual({ state: "paused", reason: `${"x".repeat(299)}…` });
    expect(r.problem).toMatch(/since/);
    expect(readToolState(write({ state: "running", since: "2026-12-05T01:00:00+01:00" })).state?.since).toBe("2026-12-05T00:00:00.000Z");
    expect(readToolState(write({ state: "running", reason: "   " })).state).toEqual({ state: "running" });
  });
  it("since: a date that does not exist, 24:00, or no offset is never sent", () => {
    for (const bad of ["2026-02-30T10:00:00Z", "2026-12-05T24:00:00Z", "2026-12-05T10:00:00", "2026-13-01T00:00:00Z", "2026-12-05T10:60:00Z", "2026-12-05T10:00:00+2400", "yesterday"])
      expect(normalizeSince(bad), bad).toBeNull();
    expect(normalizeSince("2028-02-29T23:59:59.5-05:30")).toBe("2028-03-01T05:29:59.500Z");
    expect(normalizeSince("2026-12-05T10:00Z")).toBe("2026-12-05T10:00:00.000Z");
  });
  it("reason: masked before it leaves the computer", () => {
    const r = readToolState(write({ state: "stopped", reason: "upload refused: Authorization: Bearer sk-abcdefghijklmnop1234 API_KEY=hunter2" }));
    expect(r.state?.reason).not.toMatch(/sk-abcdefghijklmnop1234|hunter2/);
    expect(r.state?.reason).toMatch(/\[redacted\]/);
  });
  it("is read only from a regular file of at most 16 KB: never a link, a FIFO (never blocks) or an oversized file", () => {
    const f = stateFileOf(ctx().values, "screen-recorder");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const elsewhere = path.join(home, "elsewhere.json");
    fs.writeFileSync(elsewhere, JSON.stringify({ state: "running" }));
    fs.symlinkSync(elsewhere, f);
    expect(readToolState(f)).toEqual({ problem: expect.stringMatching(/not a regular file/) });
    fs.rmSync(f);
    execFileSync("mkfifo", [f]);
    expect(readToolState(f)).toEqual({ problem: expect.stringMatching(/not a regular file/) });
    fs.rmSync(f);
    fs.writeFileSync(f, JSON.stringify({ state: "running", reason: "x".repeat(STATE_FILE_MAX_BYTES) }));
    expect(readToolState(f)).toEqual({ problem: expect.stringMatching(/over 16 KB/) });
  });
});

/** A fake launchctl that keeps what is loaded. */
function launchd() {
  let loaded = false;
  const calls: string[][] = [];
  const run = async (argv: string[]): Promise<ProcessResult> => {
    calls.push(argv);
    if (argv[1] === "print-disabled") return { exitCode: 0, stdout: "disabled services = {\n}\n", stderr: "" };
    if (argv[1] === "print") return loaded ? { exitCode: 0, stdout: "state = running", stderr: "" } : { exitCode: 113, stdout: "", stderr: "Could not find service" };
    if (argv[1] === "bootstrap") loaded = true;
    if (argv[1] === "bootout") loaded = false;
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}
