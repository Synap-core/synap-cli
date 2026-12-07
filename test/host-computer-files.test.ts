/**
 * The built-in `computer-files` capability (backend#1680): the runner makes
 * sure a location's folder exists, natively (no recipe, no program), and
 * answers the folder's state as one JSON object. On real folders in a temp
 * HOME, with real statfs (and a fake one where the number matters).
 *
 * What each case rules out:
 *  - a check that creates or writes anything;
 *  - an ensure that leaves a missing folder missing, makes it readable by
 *    others, or leaves its write probe behind;
 *  - `~` / `{home}` read as a folder named `~`;
 *  - a folder on an unplugged disk created on the startup disk instead;
 *  - a folder the location rules refuse (a whole home, a system folder, a
 *    `..`) touched at all;
 *  - an answer the pod cannot read (the shape is pinned by the parity test
 *    against the pod's own FolderStateSchema);
 *  - a built-in job run as a manifest recipe (it has none), or a job the
 *    runner cannot read finishing "done".
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComputerFilesRefusal, runComputerFiles } from "../src/lib/host/computer-files.js";
import { removeProbe, unmountedVolume } from "../src/lib/host/tool-setup.js";
import { runJob, type RunnerDeps } from "../src/lib/host/lease.js";
import { defaultContext } from "../src/lib/host/tool-run.js";
import type { ContainerRuntime } from "../src/lib/host/compose.js";
import type { FinishBody, FolderState, HostHub, LeasedHostJob } from "../src/lib/host/wire.js";

let home: string;
beforeEach(() => {
  // NOT under the system's temp folder: the location rules refuse /tmp (and /private on macOS) as the system's own.
  // A throwaway folder beside the tests (/home/<user>/… on Linux, the CI checkout included).
  home = fs.mkdtempSync(path.join(__dirname, ".computer-files-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

/** The location rules are the storage computer's: these cases are a Linux computer's (the devbox, CI). */
const OS = "linux";
const spaceOf = (free: number, total: number) => () => ({ freeBytes: free, totalBytes: total });
/**
 * The recorder as backend#1680's catalog declares it, trimmed: a `location`
 * whose engine keeps its data in the folder setting `storage`. The job is
 * leased on the ENGINE's installation, whose `storage` is the folder.
 */
const recorderManifest = () => ({
  settings: {
    version: 2,
    fields: [
      { key: "storage", label: "Storage folder", type: "folder", default: "~/Synap/Recordings" },
      { key: "storeOn", label: "Store on", type: "location", engine: { setting: "storage" } },
    ],
  },
});
const installation = (storage: unknown, over: Record<string, unknown> = {}) =>
  ({
    id: "22222222-3333-4444-8555-666666666666",
    kind: "tool",
    capabilityKey: "screen-recorder",
    capabilityVersion: "0.3.0",
    upstreamVersion: null,
    manifest: recorderManifest(),
    digests: {},
    settings: storage === undefined ? {} : { storage },
    ...over,
  }) as LeasedHostJob["installation"];
/** A built-in job for `p`, leased on an installation that keeps its data THERE (`storage`), unless told otherwise. */
const verbJob = (recipe: unknown, p: unknown, storage: unknown = p) => ({
  spec: { op: "verb", builtin: "computer-files", recipe, answer: "json", capabilityKey: "screen-recorder" } as Record<string, unknown>,
  parameters: { path: p } as Record<string, unknown>,
  installation: installation(storage),
});
const mode = (p: string) => fs.statSync(p).mode & 0o777;

describe("folder-ensure", () => {
  it("creates a missing folder (and its parents) 0700, proves it writable, leaves no probe, and says its space", () => {
    const dir = path.join(home, "data", "screen-library");
    const { answer } = runComputerFiles(verbJob("folder-ensure", dir), { home, os: OS, space: spaceOf(4e11, 1e12) });
    expect(answer).toEqual({ path: dir, exists: true, writable: true, created: true, freeBytes: 4e11, totalBytes: 1e12 });
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.dirname(dir))).toBe(0o700);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("an existing folder is kept as it is (created: false), its mode untouched", () => {
    const dir = path.join(home, "kept");
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(path.join(dir, "clip.mp4"), "x");
    const { answer } = runComputerFiles(verbJob("folder-ensure", dir), { home, os: OS });
    expect(answer).toMatchObject({ exists: true, writable: true, created: false });
    expect(mode(dir)).toBe(0o755);
    expect(fs.readdirSync(dir)).toEqual(["clip.mp4"]);
  });

  it("~ and {home} are this computer's home (the folder is answered as the pod named it)", () => {
    for (const given of ["~/Synap/Recordings", "{home}/Synap/Other"]) {
      const { answer } = runComputerFiles(verbJob("folder-ensure", given), { home, os: OS });
      expect(answer).toMatchObject({ path: given, exists: true, writable: true, created: true });
      expect(fs.statSync(path.join(home, given.replace(/^(~|\{home\})\//, ""))).isDirectory()).toBe(true);
    }
    expect(fs.existsSync(path.join(process.cwd(), "~"))).toBe(false);
  });

  it("real statfs: whole bytes, free at most total", () => {
    const { answer } = runComputerFiles(verbJob("folder-ensure", path.join(home, "real")), { home, os: OS });
    expect(Number.isInteger(answer.freeBytes)).toBe(true);
    expect(Number.isInteger(answer.totalBytes)).toBe(true);
    expect(answer.freeBytes!).toBeGreaterThan(0);
    expect(answer.freeBytes!).toBeLessThanOrEqual(answer.totalBytes!);
  });

  it("a folder on a disk that is not connected is never made on the startup disk", () => {
    for (const dir of ["/media/someone/T7/clips", "/mnt/nas-gone-xyz/clips"]) {
      const { answer } = runComputerFiles(verbJob("folder-ensure", dir), { home, os: OS });
      expect(answer).toMatchObject({ exists: false, writable: false, freeBytes: null, totalBytes: null });
      expect(answer.error).toMatch(/not connected/);
      expect(fs.existsSync(dir)).toBe(false);
    }
  });

  it("a folder the location rules refuse is never touched: a whole home or disk, a system folder, a .. segment", () => {
    for (const dir of ["/home/someone", "/etc/screen-library", "/proc/x", `${home}/../escape`, "relative/x"]) {
      const { answer } = runComputerFiles(verbJob("folder-ensure", dir), { home, os: OS });
      expect(answer.writable, dir).toBe(false);
      expect(answer.error, dir).toMatch(/refused/);
    }
    expect(fs.existsSync(path.join(path.dirname(home), "escape"))).toBe(false);
    // On macOS, a whole disk and the system's own trees, without case.
    for (const dir of ["/Volumes/T7", "/users/me", "/Library/Clips"]) {
      expect(runComputerFiles(verbJob("folder-ensure", dir), { home, os: "darwin" }).answer.error, dir).toMatch(/refused/);
    }
  });

  it("a file where the folder should be, or a folder it cannot write, is said in error", () => {
    const file = path.join(home, "a-file");
    fs.writeFileSync(file, "x");
    expect(runComputerFiles(verbJob("folder-ensure", file), { home, os: OS }).answer).toMatchObject({ writable: false, error: expect.stringMatching(/is a file/) });
    if (process.getuid?.() !== 0) {
      const locked = path.join(home, "locked");
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o500);
      expect(runComputerFiles(verbJob("folder-ensure", locked), { home, os: OS }).answer).toMatchObject({ exists: true, writable: false, error: expect.stringMatching(/not writable/) });
      expect(runComputerFiles(verbJob("folder-ensure", path.join(locked, "inner")), { home, os: OS }).answer).toMatchObject({ writable: false, error: expect.stringMatching(/cannot be created/) });
      fs.chmodSync(locked, 0o700);
    }
  });
});

describe("folder-check", () => {
  it("changes nothing: a missing folder stays missing, answered with the space where it would go", () => {
    const dir = path.join(home, "not", "yet");
    const { answer } = runComputerFiles(verbJob("folder-check", dir), { home, os: OS, space: spaceOf(7, 9) });
    expect(answer).toEqual({ path: dir, exists: false, writable: false, freeBytes: 7, totalBytes: 9 });
    expect(fs.existsSync(path.join(home, "not"))).toBe(false);
  });

  it("an existing folder: writable from its permission bits, no file written, no `created`", () => {
    const dir = path.join(home, "there");
    fs.mkdirSync(dir);
    const before = fs.statSync(dir).mtimeMs;
    const { answer } = runComputerFiles(verbJob("folder-check", dir), { home, os: OS });
    expect(answer).toMatchObject({ path: dir, exists: true, writable: true });
    expect("created" in answer).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.statSync(dir).mtimeMs).toBe(before);
  });
});

describe("the folder is the leased installation's, nothing else", () => {
  it("another folder, another capability, or a manifest with no location engine is refused before anything is touched", () => {
    const mine = path.join(home, "mine");
    const other = path.join(home, "other");
    expect(() => runComputerFiles(verbJob("folder-ensure", other, mine), { home, os: OS })).toThrow(/not the folder screen-recorder keeps its data in here \(its storage setting\)/);
    const job = verbJob("folder-ensure", mine);
    job.spec.capabilityKey = "media-ffmpeg";
    expect(() => runComputerFiles(job, { home, os: OS })).toThrow(/leased on screen-recorder's installation/);
    const bare = { ...verbJob("folder-ensure", mine), installation: installation(mine, { manifest: { settings: { fields: [{ key: "storage", type: "folder" }] } } }) };
    expect(() => runComputerFiles(bare, { home, os: OS })).toThrow(/declares no location/);
    expect(fs.existsSync(other) || fs.existsSync(mine)).toBe(false);
  });

  it("the setting's default counts when the installation sets none, `~` expanded on both sides, a trailing / ignored", () => {
    const fromDefault = runComputerFiles(verbJob("folder-check", path.join(home, "Synap", "Recordings"), undefined), { home, os: OS });
    expect(fromDefault.answer.path).toBe(path.join(home, "Synap", "Recordings"));
    expect(() => runComputerFiles(verbJob("folder-check", `${path.join(home, "x")}/`, "~/x"), { home, os: OS })).not.toThrow();
  });
});

describe("a disk is a mount point, not a folder that happens to exist", () => {
  it("a root under /mnt, /media, /Volumes on the SAME device as its parent is an unplugged disk's leftover: refused", () => {
    const sameDev = () => 7;
    const r = runComputerFiles(verbJob("folder-check", "/mnt/nas-x2/clips"), { home, os: OS, dev: sameDev });
    expect(r.answer).toMatchObject({ exists: false, writable: false, error: expect.stringMatching(/not mounted/) });
    // Mounted (another device than /mnt): it is checked as a folder (a check creates nothing).
    const mounted = runComputerFiles(verbJob("folder-check", "/mnt/nas-x2/clips"), { home, os: OS, dev: (p) => (p === "/mnt/nas-x2" ? 9 : 7) });
    expect(mounted.answer.error ?? "").not.toMatch(/mounted/);
    expect(unmountedVolume("/mnt/nas/x", () => null)).toBe("/mnt/nas");
    expect(unmountedVolume("/data/screen-library", () => 1)).toBeNull();
  });
});

describe("the write probe", () => {
  it("a probe that cannot be removed is said as left, never as a folder that cannot be written", () => {
    if (process.getuid?.() === 0) return;
    const dir = path.join(home, "ro");
    fs.mkdirSync(dir);
    const probe = path.join(dir, ".synap-write-check-x");
    fs.writeFileSync(probe, "");
    fs.chmodSync(dir, 0o500);
    try {
      expect(removeProbe(probe)).toBe(false);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(removeProbe(probe)).toBe(true);
  });
});

describe("a job the runner cannot read", () => {
  it("an unknown recipe, no folder, or a folder past the pod's limit is a refusal, never an answer", () => {
    expect(() => runComputerFiles(verbJob("folder-delete", "/data/x"), { home, os: OS })).toThrow(ComputerFilesRefusal);
    expect(() => runComputerFiles(verbJob("folder-ensure", undefined), { home, os: OS })).toThrow(/names no folder/);
    expect(() => runComputerFiles(verbJob("folder-ensure", `/data/${"x".repeat(1100)}`), { home, os: OS })).toThrow(/1024/);
  });
});

describe("through the job loop (runJob)", () => {
  function leased(spec: Record<string, unknown>, parameters: Record<string, unknown>): LeasedHostJob {
    return {
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      kind: "verb",
      leaseId: "11111111-2222-4333-8444-555555555555",
      leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      heartbeatIntervalSeconds: 30,
      attempt: 1,
      queuedAt: new Date().toISOString(),
      // The ENGINE's installation: its manifest has no computer-files recipe (there is none anywhere).
      installation: { ...installation(parameters.path), manifest: { ...recorderManifest(), placement: { runsOn: ["computer"] }, install: {}, recipes: [] } },
      bindingId: null,
      skillId: null,
      spec,
      parameters,
    };
  }
  function harness() {
    const order: string[] = [];
    const finishes: Array<Omit<FinishBody, "leaseId">> = [];
    const runs: string[][] = [];
    const hub: HostHub = {
      lease: async () => null,
      heartbeat: async (_j, phase) => {
        order.push(`heartbeat:${phase}`);
        return { leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), stopRequested: false, logsRequested: false };
      },
      report: async () => ({}),
      finish: async (_j, body) => {
        order.push("finish");
        finishes.push(body);
        return {};
      },
      upload: async () => {
        throw new Error("a built-in job uploads nothing");
      },
    };
    const deps: RunnerDeps = {
      hub,
      runtime: {} as ContainerRuntime,
      config: { installRoot: path.join(home, "installations"), minFreeDiskMb: 0 },
      log: () => {},
      heartbeatMs: 20,
      workRoot: path.join(home, "work"),
      toolContext: () =>
        defaultContext({
          interactive: false,
          os: OS,
          values: { home, tools: path.join(home, ".synap", "tools", "opt"), workdir: path.join(home, "work") },
          run: async (argv) => {
            runs.push(argv);
            throw new Error("a built-in job runs no program");
          },
        }),
    };
    return { order, finishes, runs, deps };
  }

  it("folder-ensure: done after RUNNING, the folder made, its state the JSON answer the pod reads, no program run", async () => {
    const h = harness();
    const dir = path.join(home, "Synap", "lib");
    const out = await runJob(
      leased({ op: "verb", builtin: "computer-files", recipe: "folder-ensure", answer: "json", capabilityKey: "screen-recorder", folderFor: { installationId: "x", setting: "storeOn" } }, { path: dir }),
      h.deps
    );
    expect(out?.status, JSON.stringify(out?.steps)).toBe("done");
    expect(h.order.indexOf("heartbeat:running")).toBeGreaterThan(-1);
    expect(h.order.at(-1)).toBe("finish");
    expect(h.runs).toEqual([]);
    const answer = JSON.parse((h.finishes[0]!.output as { stdout: string }).stdout) as FolderState;
    expect(answer).toMatchObject({ path: dir, exists: true, writable: true, created: true });
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(h.finishes[0]!.steps!.map((s) => s.name)).toEqual(["check the built-in job", "computer-files folder-ensure"]);
    expect(h.finishes[0]!.steps![1]!.detail).toMatch(/created, writable/);
  });

  it("a folder that cannot be used is still answered (done, with its error): the pod says it on the installation", async () => {
    const h = harness();
    const out = await runJob(leased({ op: "verb", builtin: "computer-files", recipe: "folder-ensure", answer: "json", capabilityKey: "screen-recorder" }, { path: "/etc/screen-library" }), h.deps);
    expect(out?.status).toBe("done");
    expect(JSON.parse((h.finishes[0]!.output as { stdout: string }).stdout)).toMatchObject({ writable: false, error: expect.stringMatching(/refused/) });
    expect(fs.existsSync("/etc/screen-library")).toBe(false);
  });

  it("an unknown built-in or recipe fails the job, before RUNNING, with no answer", async () => {
    for (const spec of [
      { op: "verb", builtin: "computer-files", recipe: "folder-delete", capabilityKey: "screen-recorder" },
      // A built-in this runner does not have, even with a recipe name computer-files knows.
      { op: "verb", builtin: "computer-shell", recipe: "folder-ensure", capabilityKey: "screen-recorder" },
      // A folder the leased installation does not keep its data in.
      { op: "verb", builtin: "computer-files", recipe: "folder-ensure", capabilityKey: "media-ffmpeg" },
    ]) {
      const h = harness();
      const out = await runJob(leased(spec, { path: path.join(home, "x") }), h.deps);
      expect(out?.status, JSON.stringify(spec)).toBe("failed");
      expect(h.finishes[0]!.output).toBeUndefined();
      expect(h.order).not.toContain("heartbeat:running");
      expect(fs.existsSync(path.join(home, "x"))).toBe(false);
    }
  });
});
