/**
 * What a tool needs on this computer beyond its program (backend#1592): the
 * settings file, the `{setting:<key>}` fill, the folders, the tool's own
 * state. The login item's own rules are in host-login-item.test.ts; the job
 * end to end (lease → finish) in host-runner.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProcessResult } from "../src/lib/host/tool.js";
import {
  applyToolSetup,
  planToolSetup,
  prepareFolder,
  readToolState,
  removeToolFiles,
  settingsFileOf,
  stateFileOf,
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
    expect(planToolSetup(input({ storage: "/x/y" }, { settingsVersion: undefined }), ctx()).settingsBody?.version).toBe(2);
    const m = recorder();
    delete (m.settings as { version?: number }).version;
    expect(planToolSetup(input({ storage: "/x/y" }, { manifest: m, settingsVersion: undefined }), ctx()).settingsBody?.version).toBe(1);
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

describe("{setting:<key>} is filled only through fillComputerText, before anything runs", () => {
  it("a folder setting: ~ and {home} expanded with this computer's home", () => {
    expect(planToolSetup(input({ storage: "~/Movies/Synap" }), ctx()).folders).toEqual([
      { path: path.join(home, "Movies", "Synap"), setting: "storage", access: "rw" },
    ]);
    expect(planToolSetup(input({ storage: "{home}/Rec" }), ctx()).folders[0]!.path).toBe(path.join(home, "Rec"));
    expect(planToolSetup(input({ storage: "/Volumes/Rec/clips" }), ctx()).loginItem?.argv).toEqual([
      path.join(home, ".synap", "tools", "opt", "recorder", "SynapRecorder"),
      "--spool",
      "/Volumes/Rec/clips",
      "--mode",
      "all",
    ]);
  });
  it("a filesystem path that names no setting is not the runner's to make ({workdir})", () => {
    expect(planToolSetup(input({ storage: "/x/y" }), ctx()).folders.map((f) => f.setting)).toEqual(["storage"]);
  });
  it("refuses a control character, a leading -, and a required setting with no value", () => {
    expect(() => planToolSetup(input({ storage: "/x\ny" }), ctx())).toThrow(/control character/);
    expect(() => planToolSetup(input({ storage: "/x", mode: "-rf" }), ctx())).toThrow(/starts with "-"/);
    expect(() => planToolSetup(input({}), ctx())).toThrow(/no value for the setting storage/);
  });
  it("refuses a block it cannot read (never read as none): a declared login item name, a broken settings block", () => {
    const named = recorder({ loginItem: { darwin: { name: "com.apple.Finder", program: "recorder" } } });
    expect(() => planToolSetup(input({ storage: "/x" }, { manifest: named }), ctx())).toThrow(ToolBlockError);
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
    expect(readToolState(write({ state: "running", since: "2026-12-05T01:00:00+01:00" })).state?.since).toBe("2026-12-05T01:00:00+01:00");
    expect(readToolState(write({ state: "running", reason: "   " })).state).toEqual({ state: "running" });
  });
});

/** A fake launchctl that keeps what is loaded. */
function launchd() {
  let loaded = false;
  const calls: string[][] = [];
  const run = async (argv: string[]): Promise<ProcessResult> => {
    calls.push(argv);
    if (argv[1] === "print") return loaded ? { exitCode: 0, stdout: "state = running", stderr: "" } : { exitCode: 113, stdout: "", stderr: "Could not find service" };
    if (argv[1] === "bootstrap") loaded = true;
    if (argv[1] === "bootout") loaded = false;
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}
