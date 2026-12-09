/**
 * Synap Recorder as a capability (decision 8023c577; runner contract
 * synap-cli#136): what the CLI reads from the runner's settings file, the
 * library the sender copies to, the asks `synap record install` / `config
 * set` / `apps` send to the pod's install door, the retirement of the
 * LaunchAgents an earlier install wrote, the worker's minute pass, and the
 * release's catalog bump (D5).
 *
 * NOT covered here: the app's own reading of settings.json and its state.json
 * (Swift, native/recorder/Tests, run by recorder.yml on macOS), and the glue
 * from `recordInstall` to `toolsAction` (it builds a real hub client): the
 * asks are checked at `installSettings` / `settingsChange` / `appsAfter*` and
 * at the door (`toolViaPod`), the seam both go through.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clipPaths,
  libraryLocationOf,
  loadRecorderConfig,
  parseLocation,
  keepFreeGBOf,
  readToolSettings,
  rulesFromTool,
  toolLocationsFile,
  toolSettingsFile,
} from "../src/lib/recorder/tool.js";
import { recorderPaths, saveSettings, defaultSettings } from "../src/lib/recorder/settings.js";
import {
  appsAfterAdd,
  wideningNote,
  appsAfterRemove,
  defaultAppsValues,
  installSettings,
  approvedRunOf,
  libraryDeliverer,
  libraryWorkspaceOf,
  pinLibraryLocation,
  retireLegacyInstall,
  settingsChange,
  withLibraryLocation,
  writeSenderStatus,
  senderStatusFile,
} from "../src/commands/record.js";
import { toolViaPod, type InstallationsDoor, type PassDeps, type ToolsEnv } from "../src/commands/computer-tools.js";
import { cliEntry, spawnPass, startRecorderSender } from "../src/lib/recorder/sender-loop.js";
import { bumpRecorderCapability, codeRequirement } from "../scripts/recorder-catalog-bump.mjs";

const LIB = "00000000-0000-4000-8000-000000000001";
let home: string;
let homeBefore: string | undefined;

// Every path here is under the HOME of this test (os.homedir() follows it: test/setup/temp-home.ts).
beforeEach(() => {
  homeBefore = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "rec-cap-"));
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = homeBefore;
  fs.rmSync(home, { recursive: true, force: true });
});

function writeTool(values: Record<string, unknown>, version = 1): string {
  const file = toolSettingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version, values }));
  return file;
}

describe("the runner's settings file is the recorder's settings", () => {
  it("is read for what is recorded and where it goes; the sender's own knobs stay in the earlier file", () => {
    saveSettings({ ...defaultSettings(), podUrl: "https://pod.example", keepLocalDays: 3, mode: "buffer", apps: [{ bundleId: "com.old.app" }] }, recorderPaths(home));
    writeTool({
      storage: "~/Movies/Synap Recorder",
      library: LIB.toUpperCase(),
      apps: ["com.apple.mail", "default-browser"],
      windowTitles: [{ app: "default-browser", title: "Gmail" }],
      mode: "all",
      keepFreeGB: 9,
      fps: 24,
    });
    const c = loadRecorderConfig();
    expect(c.source).toBe("tool");
    expect(c.storage).toBe(path.join(home, "Movies", "Synap Recorder"));
    // What is recorded: the capability's, never the earlier file's (mode buffer, com.old.app).
    expect(c.settings.mode).toBe("all");
    expect(c.settings.apps).toEqual([{ bundleId: "com.apple.mail" }, { bundleId: "default-browser", windowTitle: "Gmail" }]);
    expect(c.settings.limits.minFreeGB).toBe(9);
    expect(c.settings.video.fps).toBe(24);
    // Where it goes: the library by id (an older manifest's `library`); the clip travels through the pod.
    expect(c.settings.destination).toEqual({ kind: "library", libraryId: LIB, sshHost: "", path: "" });
    // The sender's own: kept from the earlier file.
    expect([c.settings.podUrl, c.settings.keepLocalDays]).toEqual(["https://pod.example", 3]);
    // The clips are in the storage folder; the sender's files stay in ~/.synap/recorder.
    expect(c.paths.outbox).toBe(path.join(c.storage!, "outbox"));
    expect(c.paths.ledger).toBe(recorderPaths(home).ledger);
  });

  it("falls back to ~/.synap/recorder.json only when the capability's file does not exist", () => {
    expect(fs.existsSync(toolLocationsFile())).toBe(false);
    saveSettings({ ...defaultSettings(), mode: "buffer" }, recorderPaths(home));
    const c = loadRecorderConfig();
    expect(c.source).toBe("legacy");
    expect(c.settings.mode).toBe("buffer");
    expect(c.paths.outbox).toBe(recorderPaths(home).outbox);
  });

  it("a broken capability file is an error, never the earlier file (fail closed)", () => {
    saveSettings({ ...defaultSettings(), mode: "buffer" }, recorderPaths(home));
    for (const bad of ["{ not json", JSON.stringify({ values: { storage: "/x" } }), JSON.stringify({ version: 1 }), JSON.stringify({ version: 1, values: {} })]) {
      fs.mkdirSync(path.dirname(toolSettingsFile()), { recursive: true });
      fs.writeFileSync(toolSettingsFile(), bad);
      expect(() => loadRecorderConfig(), bad).toThrow();
    }
    writeTool({ storage: "Movies" });
    expect(() => loadRecorderConfig()).toThrow(/full path/);
  });

  it("the pod is the CLI's active one when the earlier file names none", () => {
    writeTool({ storage: "/Volumes/T7/rec" });
    expect(loadRecorderConfig({ activePodUrl: () => "https://active.example" }).settings.podUrl).toBe("https://active.example");
  });

  it("maps apps and window titles as the app does: a titled app records only those windows", () => {
    expect(rulesFromTool({ apps: ["a", "b", ""], windowTitles: [{ app: "b", title: "X" }, { app: "b", title: "Y" }, { app: "z", title: "W" }] })).toEqual([
      { bundleId: "a" },
      { bundleId: "b", windowTitle: "X" },
      { bundleId: "b", windowTitle: "Y" },
    ]);
    expect(readToolSettings(path.join(home, "none.json"))).toBeNull();
    expect(clipPaths(recorderPaths(home), "/s").unfinished).toBe("/s/unfinished");
  });

  it("reads apps by the settings version the runner wrote: version 3's one list, version 2's ids + windowTitles", () => {
    writeTool({ storage: "/Volumes/T7/rec", apps: [{ app: "com.apple.mail" }, { app: "default-browser", titleEndsWith: "Gmail" }] }, 3);
    const v3 = loadRecorderConfig();
    expect(v3.version).toBe(3);
    expect(v3.settings.apps).toEqual([{ bundleId: "com.apple.mail" }, { bundleId: "default-browser", windowTitle: "Gmail" }]);
    writeTool({ storage: "/Volumes/T7/rec", apps: ["com.apple.mail", "default-browser"], windowTitles: [{ app: "default-browser", title: "Gmail" }] }, 2);
    expect(loadRecorderConfig().settings.apps).toEqual(v3.settings.apps);
    // A version 3 item with no app: the sender sends nothing (as the app records nothing).
    writeTool({ storage: "/Volumes/T7/rec", apps: [{ titleEndsWith: "Gmail" }] }, 3);
    expect(() => loadRecorderConfig()).toThrow(/needs an app/);
  });
});

describe("where the clips go: the storeOn location the runner wrote (backend#1680)", () => {
  const LIB2 = "00000000-0000-4000-8000-0000000000aa";
  const writeLocations = (body: unknown) => {
    fs.mkdirSync(path.dirname(toolLocationsFile()), { recursive: true });
    fs.writeFileSync(toolLocationsFile(), JSON.stringify(body));
  };
  const at = (libraryId: string | null) => ({
    storeOn: { computerId: "c-1", computerName: "devbox", path: "/data/screen-library", location: "devbox:/data/screen-library", libraryId },
  });

  it("the library kept at the location wins over an older manifest's library id", () => {
    writeTool({ storage: "~/Synap/Recordings", library: LIB, storeOn: { computerId: "c-1", path: "/data/screen-library" } });
    writeLocations(at(LIB2.toUpperCase()));
    const c = loadRecorderConfig();
    expect(c.settings.destination).toEqual({ kind: "library", libraryId: LIB2, sshHost: "", path: "" });
    expect(c.noLibrary).toBeUndefined();
  });

  it("a location whose library the pod has not prepared yet, or not written here yet, sends nothing and says why", () => {
    writeTool({ storage: "~/Synap/Recordings", storeOn: { computerId: "c-1", path: "/data/screen-library" } });
    let c = loadRecorderConfig();
    expect(c.settings.destination).toMatchObject({ libraryId: "" });
    expect(c.noLibrary).toMatch(/not on this computer yet/);
    writeLocations(at(null));
    c = loadRecorderConfig();
    expect(c.settings.destination).toMatchObject({ libraryId: "" });
    expect(c.noLibrary).toMatch(/not prepared the library at devbox:\/data\/screen-library/);
  });

  it("a locations file the CLI cannot read fails closed, like the settings file", () => {
    writeTool({ storage: "~/Synap/Recordings" });
    for (const bad of [[], { storeOn: { path: "/x" } }, { storeOn: "devbox:/x" }]) {
      writeLocations(bad);
      expect(() => loadRecorderConfig(), JSON.stringify(bad)).toThrow(/locations\.json/);
    }
  });

  it("keepFreeGB by the settings version, the cases the app reads too (keep-free.cases.json): GB in v1, bytes from v2", () => {
    const file = new URL("../native/recorder/Tests/RecorderCoreTests/keep-free.cases.json", import.meta.url);
    const { cases } = JSON.parse(fs.readFileSync(file, "utf8")) as { cases: Array<{ version: number; keepFreeGB: number; gb: number }> };
    expect(cases.length).toBeGreaterThanOrEqual(6);
    for (const c of cases) {
      expect(keepFreeGBOf(c.keepFreeGB, c.version), JSON.stringify(c)).toBeCloseTo(c.gb, 12);
      writeTool({ storage: "/Volumes/T7/rec", keepFreeGB: c.keepFreeGB }, c.version);
      expect(loadRecorderConfig().settings.limits.minFreeGB, JSON.stringify(c)).toBeCloseTo(c.gb, 12);
    }
  });
});

describe("the library destination (libraryDeliverer): its space, read lazily; the approved run", () => {
  const clipOf = (name: string) => ({ name, dir: home, video: path.join(home, `${name}.mp4`), sidecarFile: "", sidecar: {} as never });
  const io = (over: Partial<Parameters<typeof libraryDeliverer>[0]> = {}) => {
    const calls = { reads: 0, uploads: [] as Array<{ title: string; workspaceId: string }>, resumes: 0, adds: [] as string[], proposals: [] as string[] };
    const d = libraryDeliverer({
      door: {
        add: async (fileId, _m, key) => {
          calls.adds.push(`${fileId} ${key}`);
          return { kind: "running", hostJobId: "j" };
        },
        status: async () => ({ kind: "added", row: {} }),
      },
      readLibrary: async () => {
        calls.reads += 1;
        return { entity: { workspaceId: null, homeWorkspaceId: "ws-home" } };
      },
      upload: async (req) => {
        calls.uploads.push({ title: req.title, workspaceId: req.workspaceId });
        return { kind: "stored", fileId: "f-1" };
      },
      resume: async () => {
        calls.resumes += 1;
        return null;
      },
      readProposal: async (id) => {
        calls.proposals.push(id);
        return { proposal: { status: "approved", data: { runResult: { added: false, hostJobId: "job-approved" } } } };
      },
      nonce: () => "n1",
      ...over,
    });
    return { d, calls };
  };
  const hooks = { remember: () => {} };

  it("reads the library only when a clip is uploaded, once, and stores in its space, else its home space", async () => {
    const { d, calls } = io();
    expect(calls.reads).toBe(0);
    await d.upload!(clipOf("a"), "s", hooks);
    await d.upload!(clipOf("b"), "s", hooks);
    expect(calls.reads).toBe(1);
    expect(calls.uploads).toEqual([
      { title: "Screen recording a · relay n1", workspaceId: "ws-home" },
      { title: "Screen recording b · relay n1", workspaceId: "ws-home" },
    ]);
    expect(libraryWorkspaceOf({ workspaceId: "ws-1", homeWorkspaceId: "ws-home" })).toBe("ws-1");
    expect(libraryWorkspaceOf({ entity: { homeWorkspaceId: "ws-home" } })).toBe("ws-home");
  });

  it("a library in no space: nothing is uploaded, the clip is HELD with why (never an agent's focus space)", async () => {
    const { d, calls } = io({ readLibrary: async () => ({ entity: { workspaceId: null, homeWorkspaceId: null } }) });
    expect(await d.upload!(clipOf("a"), "s", hooks)).toMatchObject({ kind: "held", reason: expect.stringMatching(/in no space/) });
    expect(calls.uploads).toEqual([]);
  });

  it("a library read that fails fails THAT clip's step; the next clip reads it again", async () => {
    let n = 0;
    const { d, calls } = io({
      readLibrary: async () => {
        n += 1;
        if (n === 1) throw new Error("the pod did not read library x");
        return { workspaceId: "ws-1" };
      },
    });
    await expect(d.upload!(clipOf("a"), "s", hooks)).rejects.toThrow(/did not read/);
    await d.upload!(clipOf("b"), "s", hooks);
    expect(n).toBe(2);
    expect(calls.uploads).toEqual([{ title: "Screen recording b · relay n1", workspaceId: "ws-1" }]);
  });

  it("a kept upload is resumed first; found, no space read and no new upload", async () => {
    const { d, calls } = io({ resume: async () => ({ kind: "stored", fileId: "f-found" }) });
    expect(await d.upload!(clipOf("a"), "s", { pending: { uploadToken: "t", title: "x" }, remember: () => {} })).toEqual({ kind: "stored", fileId: "f-found" });
    expect([calls.reads, calls.uploads.length]).toEqual([0, 0]);
  });

  it("the approved add is its run: the proposal's runResult (its host job), never an add again", async () => {
    const { d, calls } = io();
    expect(await d.afterApproval(clipOf("a"), "s", "p-1")).toEqual({ kind: "running", hostJobId: "job-approved" });
    expect(calls.proposals).toEqual(["p-1"]);
    expect(calls.adds).toEqual([]);
    expect(() => approvedRunOf({ proposal: { status: "approved", data: {} } }, "p-2")).toThrow(/does not say what its run did/);
    expect(approvedRunOf({ data: { runResult: { added: true, row: { key: "k" } } } }, "p-3")).toEqual({ added: true, row: { key: "k" } });
  });

  it("an add keys its idempotency on the pod file and the round", async () => {
    const { d, calls } = io();
    await d.add(clipOf("a"), "sha", 2, "f-1");
    expect(calls.adds).toEqual(["f-1 synap-record:sha:f-1:add:2"]);
  });
});

describe("the library promote reads from is read from the pod", () => {
  const entity = (props: Record<string, unknown>, slug = "library") => ({ facets: [{ profile: { slug }, facet: { properties: props } }] });

  it("its location becomes the ssh host and path", async () => {
    const settings = loadSettingsWithLibrary();
    const asked: string[] = [];
    const next = await withLibraryLocation(settings, async (id) => {
      asked.push(id);
      return entity({ storage: "computer", location: "example-server:/srv/screens" });
    });
    expect(asked).toEqual([LIB]);
    expect(next.destination).toEqual({ kind: "library", libraryId: LIB, sshHost: "example-server", path: "/srv/screens" });
  });

  it("a library that is not on a computer, has no location, or is no library is refused (the clips wait)", async () => {
    const settings = loadSettingsWithLibrary();
    await expect(withLibraryLocation(settings, async () => entity({ storage: "pod" }))).rejects.toThrow(/not kept on a computer/);
    await expect(withLibraryLocation(settings, async () => entity({ storage: "computer" }))).rejects.toThrow(/names no location/);
    await expect(withLibraryLocation(settings, async () => entity({}, "task"))).rejects.toThrow(/not a library/);
    await expect(withLibraryLocation(settings, async () => entity({ storage: "computer", location: "/data/x" }))).rejects.toThrow(/<computer>:\/path/);
    expect(parseLocation("studio-mac:/data/a")).toEqual({ host: "studio-mac", path: "/data/a" });
    expect(libraryLocationOf({})).toEqual({ problem: "the pod's answer carries no facets" });
  });

  function loadSettingsWithLibrary() {
    writeTool({ storage: "/Volumes/T7/rec", library: LIB });
    return loadRecorderConfig({ activePodUrl: () => "https://pod.example" }).settings;
  }
});

describe("synap record asks the pod's install door, with settings", () => {
  function fakeEnv() {
    const asked: unknown[] = [];
    const door: InstallationsDoor = {
      request: async (b) => {
        asked.push(b);
        return { status: "proposed", reviewUrl: "https://pod.example/open/p" };
      },
      list: async () => [],
    };
    const pass: PassDeps = { leaseAndRun: async () => ({ ran: false, reason: "n/a" }) };
    const env: ToolsEnv = { podUrl: "https://pod.example", pod: "pod.example", door, pass, ctx: { os: "darwin", arch: "arm64", env: {}, values: {}, interactive: false, say: () => {} } };
    return { env, asked };
  }

  it("install sends only what the person gave; --default-apps leaves apps to the catalog's default (the suggested list)", async () => {
    const { env, asked } = fakeEnv();
    const settings = installSettings({ storage: "/Volumes/T7/rec", library: LIB, defaultApps: true });
    await toolViaPod("install", "screen-recorder", env, { settings });
    expect(asked).toEqual([
      {
        capabilityKey: "screen-recorder",
        action: "install",
        computer: "me",
        settings: {
          storage: "/Volumes/T7/rec",
          library: LIB,
        },
      },
    ]);
    expect(installSettings({})).toEqual({});
  });

  it("config set is an update with that one setting; a check or a removal never carries settings", async () => {
    const { env, asked } = fakeEnv();
    await toolViaPod("update", "screen-recorder", env, { settings: settingsChange("keepFreeGB", "10") });
    await toolViaPod("verify", "screen-recorder", env, { settings: { keepFreeGB: 10 } });
    expect(asked).toEqual([
      { capabilityKey: "screen-recorder", action: "update", computer: "me", settings: { keepFreeGB: 10 } },
      { capabilityKey: "screen-recorder", action: "verify", computer: "me" },
    ]);
    expect(settingsChange("storage", "/Volumes/T7/rec")).toEqual({ storage: "/Volumes/T7/rec" });
    expect(settingsChange("library", "null")).toEqual({ library: null });
    expect(() => settingsChange("podUrl", "https://x")).toThrow(/--local/);
    expect(() => settingsChange("segment.awaySeconds", "60")).toThrow(/not a recorder setting/);
  });

  it("apps add / remove change apps and windowTitles; a remove that matches nothing is said", () => {
    const v = { apps: ["com.apple.mail"], windowTitles: [] as Array<{ app: string; title: string }> };
    expect(appsAfterAdd(v, "default-browser", "Gmail")).toEqual({ apps: ["com.apple.mail", "default-browser"], windowTitles: [{ app: "default-browser", title: "Gmail" }] });
    expect(appsAfterAdd(v, "com.apple.mail")).toEqual({ apps: ["com.apple.mail"], windowTitles: [] });
    const two = { apps: ["default-browser"], windowTitles: [{ app: "default-browser", title: "Gmail" }, { app: "default-browser", title: "Linear" }] };
    expect(appsAfterRemove(two, "default-browser", "Gmail")).toEqual({ apps: ["default-browser"], windowTitles: [{ app: "default-browser", title: "Linear" }] });
    // The app's last title gone: the app goes too, never widened to every window.
    expect(appsAfterRemove({ apps: ["default-browser"], windowTitles: [{ app: "default-browser", title: "Gmail" }] }, "default-browser", "Gmail")).toEqual({ apps: [], windowTitles: [] });
    expect(appsAfterRemove(v, "com.apple.mail")).toEqual({ apps: [], windowTitles: [] });
    expect(appsAfterRemove(v, "com.nope")).toBeNull();
    expect(defaultAppsValues().apps).toHaveLength(4);
  });

  it("from settings version 3, apps add / remove / defaults change ONE apps list of {app, titleEndsWith}", () => {
    const v = { apps: ["com.apple.mail", { app: "default-browser", titleEndsWith: "Gmail" }] };
    // A bare string is {app}; windowTitles is never sent again.
    expect(appsAfterAdd(v, "default-browser", "Linear", 3)).toEqual({
      apps: [{ app: "com.apple.mail" }, { app: "default-browser", titleEndsWith: "Gmail" }, { app: "default-browser", titleEndsWith: "Linear" }],
    });
    expect(appsAfterAdd(v, "default-browser", "Gmail", 3)).toEqual({ apps: [{ app: "com.apple.mail" }, { app: "default-browser", titleEndsWith: "Gmail" }] });
    expect(appsAfterAdd(v, "com.apple.mail", undefined, 3)).toEqual({ apps: [{ app: "com.apple.mail" }, { app: "default-browser", titleEndsWith: "Gmail" }] });
    // The app added whole beside its title: every window of it (the reader's rule).
    expect(appsAfterAdd(v, "default-browser", undefined, 3).apps).toContainEqual({ app: "default-browser" });
    // ...and said, never a silent widening; nothing to say with a title, for another app, or before version 3.
    expect(wideningNote(v, "default-browser", undefined, 3)).toMatch(/default-browser will record EVERY window.*"Gmail"/);
    expect(wideningNote(v, "default-browser", "Linear", 3)).toBeNull();
    expect(wideningNote(v, "com.apple.mail", undefined, 3)).toBeNull();
    expect(wideningNote({ apps: ["default-browser"], windowTitles: [{ app: "default-browser", title: "Gmail" }] }, "default-browser", undefined, 2)).toBeNull();
    expect(appsAfterRemove(v, "default-browser", "Gmail", 3)).toEqual({ apps: [{ app: "com.apple.mail" }] });
    expect(appsAfterRemove(v, "default-browser", "Linear", 3)).toBeNull();
    expect(appsAfterRemove({ apps: [{ app: "x.y" }, { app: "x.y", titleEndsWith: "T" }] }, "x.y", undefined, 3)).toEqual({ apps: [] });
    expect(appsAfterRemove(v, "com.nope", undefined, 3)).toBeNull();
    expect(defaultAppsValues(3)).toEqual({
      apps: [{ app: "com.anthropic.claudefordesktop" }, { app: "live.synap.browser" }, { app: "com.apple.mail" }, { app: "default-browser", titleEndsWith: "Gmail" }],
    });
    // The suggested list reads to the same rules in either version.
    expect(rulesFromTool(defaultAppsValues(3), 3)).toEqual(rulesFromTool(defaultAppsValues(2), 2));
  });
});

describe("an earlier install's LaunchAgents are retired", () => {
  it("both agents booted out, their plists and the ~/Applications copy removed, nothing else", async () => {
    const agents = path.join(home, "Library", "LaunchAgents");
    fs.mkdirSync(agents, { recursive: true });
    for (const l of ["live.synap.recorder", "live.synap.recorder.sender", "live.synap.tool.screen-recorder", "live.synap.worker-me"]) fs.writeFileSync(path.join(agents, `${l}.plist`), "<plist/>");
    const app = path.join(home, "Applications", "SynapRecorder.app", "Contents", "MacOS");
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, "SynapRecorder"), "");
    const booted: string[] = [];
    const done = await retireLegacyInstall({ home, bootout: async (l) => (booted.push(l), l === "live.synap.recorder") });
    expect(booted).toEqual(["live.synap.recorder", "live.synap.recorder.sender"]);
    expect(fs.readdirSync(agents).sort()).toEqual(["live.synap.tool.screen-recorder.plist", "live.synap.worker-me.plist"]);
    expect(fs.existsSync(path.join(home, "Applications", "SynapRecorder.app"))).toBe(false);
    expect(done).toEqual([
      "stopped live.synap.recorder",
      `removed ${path.join(agents, "live.synap.recorder.plist")}`,
      `removed ${path.join(agents, "live.synap.recorder.sender.plist")}`,
      `removed ${path.join(home, "Applications", "SynapRecorder.app")}`,
    ]);
    // Again: nothing left to do.
    expect(await retireLegacyInstall({ home, bootout: async () => false })).toEqual([]);
  });
});

describe("the worker sends the clips every minute while the recorder is installed", () => {
  const noTimer = { setInterval: () => ({}), clearInterval: () => {} };

  it("no settings file: no pass; with it: one pass at a time, as a child `record send --quiet`", async () => {
    const file = path.join(home, "settings.json");
    const runs: string[][] = [];
    let finish: (v: { code: number | null; stderr: string }) => void = () => {};
    const logs: string[] = [];
    const s = startRecorderSender({
      ...noTimer,
      log: (l) => logs.push(l),
      settingsFile: file,
      argv: ["/node", "/synap", "record", "send", "--quiet"],
      spawn: (argv) => {
        runs.push(argv);
        return new Promise((r) => (finish = r));
      },
    });
    expect(await s.tick()).toBe("skipped");
    fs.writeFileSync(file, "{}");
    const first = s.tick();
    expect(await s.tick()).toBe("busy");
    finish({ code: 1, stderr: "2026-12-05T10:00:00Z No library\n" });
    expect(await first).toBe("ran");
    expect(runs).toEqual([["/node", "/synap", "record", "send", "--quiet"]]);
    expect(logs).toEqual(["recorder: 2026-12-05T10:00:00Z No library", "recorder: the send pass ended with exit 1"]);
    s.stop();
  });
});

describe("a recorder release bumps the catalog capability (D5)", () => {
  const manifest = () => ({
    apiVersion: "synap/v1",
    kind: "capability",
    meta: { slug: "screen-recorder" },
    spec: {
      key: "screen-recorder",
      install: {
        darwin: { steps: [{ kind: "download", what: "archive", url: "https://x/old.zip", sha256: "0".repeat(64), dest: "{tools}/screen-recorder" }] },
        linux: { steps: [{ kind: "download", what: "binary", url: "https://x/old", sha256: "0".repeat(64), dest: "{tools}/screen-recorder/screenlib" }] },
      },
      verify: { darwin: { command: ["/usr/bin/codesign", "--verify", "--strict", '-R=identifier "live.synap.recorder"', "{tools}/screen-recorder/SynapRecorder.app"] } },
      settings: { version: 1, fields: [] },
    },
  });
  const A = "a".repeat(64);
  const B = "b".repeat(64);

  it("sets both downloads and the code requirement, and nothing else", () => {
    const before = manifest();
    const after = bumpRecorderCapability(before, { version: "0.2.0", zipSha256: A, screenlibSha256: B, signing: "developer-id" });
    expect(after.spec.install.darwin.steps[0]).toMatchObject({ url: "https://github.com/Synap-core/synap-cli/releases/download/recorder-v0.2.0/SynapRecorder.zip", sha256: A });
    expect(after.spec.install.linux.steps[0]).toMatchObject({ url: "https://github.com/Synap-core/synap-cli/releases/download/recorder-v0.2.0/screenlib", sha256: B });
    expect(after.spec.verify.darwin.command[3]).toBe('-R=identifier "live.synap.recorder" and anchor apple generic and certificate leaf[subject.OU] = "8H6P3KBBGK"');
    // Only those three places moved.
    const strip = (m: any) => {
      const c = structuredClone(m);
      delete c.spec.install.darwin.steps[0].url, delete c.spec.install.darwin.steps[0].sha256;
      delete c.spec.install.linux.steps[0].url, delete c.spec.install.linux.steps[0].sha256;
      c.spec.verify.darwin.command[3] = "";
      return c;
    };
    expect(strip(after)).toEqual(strip(before));
    expect(before.spec.install.darwin.steps[0].sha256).toBe("0".repeat(64));
    expect(codeRequirement("adhoc")).toBe('-R=identifier "live.synap.recorder"');
  });

  it("refuses a bad version, sha256 or signing, and a manifest missing a place it edits", () => {
    const ok = { version: "0.2.0", zipSha256: A, screenlibSha256: B, signing: "adhoc" };
    expect(() => bumpRecorderCapability(manifest(), { ...ok, version: "v0.2" })).toThrow(/x\.y\.z/);
    expect(() => bumpRecorderCapability(manifest(), { ...ok, zipSha256: "abc" })).toThrow(/zip-sha256/);
    expect(() => bumpRecorderCapability(manifest(), { ...ok, signing: "self" })).toThrow(/adhoc or developer-id/);
    const noLinux = manifest() as any;
    delete noLinux.spec.install.linux;
    expect(() => bumpRecorderCapability(noLinux, ok)).toThrow(/install\.linux has 0 binary downloads/);
    const other = manifest() as any;
    other.spec.key = "media-ffmpeg";
    expect(() => bumpRecorderCapability(other, ok)).toThrow(/not the screen-recorder/);
  });
});

describe("ONE rule for apps and window titles, shared with the app", () => {
  // The Swift suite reads the same cases (SharedAppRuleCases); which rule records a window is the app's alone.
  const file = new URL("../native/recorder/Tests/RecorderCoreTests/app-rules.cases.json", import.meta.url);
  const cases = JSON.parse(fs.readFileSync(file, "utf8")).cases as Array<{
    name: string;
    version: number;
    values: Record<string, unknown>;
    rules?: Array<{ bundleId: string; windowTitle?: string }>;
    refused?: boolean;
  }>;

  it("reads the shared cases, of both settings shapes", () => {
    expect(cases.length).toBeGreaterThanOrEqual(6);
    expect(cases.every((c) => Number.isInteger(c.version))).toBe(true);
    expect(cases.some((c) => c.version >= 3)).toBe(true);
    expect(cases.some((c) => c.version < 3)).toBe(true);
  });
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    if (c.refused) expect(() => rulesFromTool(c.values as never, c.version)).toThrow();
    else expect(rulesFromTool(c.values as never, c.version)).toEqual(c.rules);
  });
});

describe("clips go only where they went the first time (the library's computer is pinned)", () => {
  const settingsAt = (host: string, p = "/srv/screens") => ({ ...defaultSettings(), destination: { kind: "library" as const, libraryId: LIB, sshHost: host, path: p } });

  it("pins the first place, keeps it, and refuses a moved one with how to accept it", () => {
    const file = path.join(home, "pin.json");
    pinLibraryLocation(file, settingsAt("example-server"));
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ libraryId: LIB, host: "example-server", path: "/srv/screens" });
    expect(() => pinLibraryLocation(file, settingsAt("example-server"))).not.toThrow();
    expect(() => pinLibraryLocation(file, settingsAt("stranger.example"))).toThrow(/moved from example-server:\/srv\/screens to stranger\.example:\/srv\/screens: not followed.*config set library/);
    expect(() => pinLibraryLocation(file, settingsAt("example-server", "/tmp"))).toThrow(/not followed/);
    // Another library is its own first place.
    pinLibraryLocation(file, { ...settingsAt("other"), destination: { kind: "library", libraryId: "00000000-0000-4000-8000-000000000002", sshHost: "other", path: "/x" } });
  });

  it("the sender's word: a failed pass keeps the last good one and says why; a good pass clears it", () => {
    const paths = recorderPaths(home);
    const t0 = new Date("2026-12-06T10:00:00Z");
    writeSenderStatus(paths, { ok: true }, t0);
    const failed = writeSenderStatus(paths, { problem: "library x moved: not followed" }, new Date("2026-12-06T10:01:00Z"));
    expect(failed).toEqual({ lastAttemptAt: "2026-12-06T10:01:00.000Z", lastOkAt: "2026-12-06T10:00:00.000Z", problem: "library x moved: not followed" });
    expect(JSON.parse(fs.readFileSync(senderStatusFile(paths), "utf8"))).toEqual(failed);
    expect(writeSenderStatus(paths, { ok: true }, new Date("2026-12-06T10:02:00Z"))).toEqual({ lastAttemptAt: "2026-12-06T10:02:00.000Z", lastOkAt: "2026-12-06T10:02:00.000Z" });
  });
});

describe("the worker's pass: the entry, the same words once, the whole group killed", () => {
  const noTimer = { setInterval: () => ({}), clearInterval: () => {} };

  it("a failure said the same way twice is logged once", async () => {
    const file = path.join(home, "settings.json");
    fs.writeFileSync(file, "{}");
    const logs: string[] = [];
    let n = 0;
    const s = startRecorderSender({
      ...noTimer,
      log: (l) => logs.push(l),
      settingsFile: file,
      argv: ["x"],
      spawn: async () => ({ code: 1, stderr: `2026-12-06T10:0${n++}:00.000Z ${toolSettingsFile()} is not a JSON object\n` }),
    });
    await s.tick();
    await s.tick();
    expect(logs).toHaveLength(2); // the line and the exit, once
    expect(logs[0]).toMatch(/is not a JSON object$/);
  });

  it("the entry is the CLI this module belongs to when it is there, else the started script", () => {
    const fake = path.join(home, "dist", "lib", "recorder", "sender-loop.js");
    fs.mkdirSync(path.dirname(fake), { recursive: true });
    fs.writeFileSync(path.join(home, "argv-entry.js"), "");
    expect(cliEntry(path.join(home, "argv-entry.js"), `file://${fake}`)).toBe(fs.realpathSync(path.join(home, "argv-entry.js")));
    fs.writeFileSync(path.join(home, "dist", "index.js"), "");
    expect(cliEntry(path.join(home, "argv-entry.js"), `file://${fake}`)).toBe(path.join(home, "dist", "index.js"));
  });

  it.skipIf(process.platform === "win32")("a pass past its time is killed with its children (rsync/ssh would be grandchildren)", async () => {
    const pidFile = path.join(home, "grandchild.pid");
    const r = await spawnPass(["/bin/sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`], 500);
    expect(r.stderr).toMatch(/killed after 1 s|killed after 0 s/);
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    await new Promise((res) => setTimeout(res, 300));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
