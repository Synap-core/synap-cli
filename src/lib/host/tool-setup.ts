/**
 * What a tool needs on this computer beyond its program (founder decision
 * 8023c577; contract backend#1592): its SETTINGS file, its FOLDERS, its LOGIN
 * ITEM, and the STATE it says it is in. `lease.ts` runs it around the tool's
 * install, update, verify and remove (`tool-run.ts`), for a leased host job.
 *
 * The runner contract a tool follows (the recorder is the first, lane W4):
 *
 *   {tools}/<capabilityKey>/settings.json
 *       `{ "version": <settingsVersion>, "values": { <key>: <value> } }`,
 *       the settings the person approved for THIS computer, written by the
 *       runner on install, update and verify when its content changed
 *       (atomic, mode 0600), removed on uninstall and when the capability no
 *       longer declares settings. The tool reads it; it never writes it.
 *   {tools}/<capabilityKey>/locations.json
 *       `{ <setting key>: { computerId, computerName, path, location,
 *       libraryId } }`, the installation's `location` settings as the pod
 *       resolved them at the lease (backend#1680): where the tool's data
 *       lives and the library kept there. Same rules as settings.json
 *       (atomic, 0600, written when its content changed), removed on
 *       uninstall and when the lease names no location.
 *   {tools}/<capabilityKey>/state.json
 *       `{ "state": "running" | "paused" | "stopped", "reason"?: string,
 *       "since"?: ISO 8601 date-time }`, written by the TOOL whenever its
 *       state changes (a regular file, at most 16 KB). The runner reads it at
 *       every verify and install/update finish and sends it as `toolState`:
 *       `since` normalised to UTC (`toISOString`), `reason` masked
 *       (`redactSecrets`) and cut to 300. After an install or an update only
 *       a state written once the old program was gone is sent; a remove sends
 *       none (the file is removed). Every program running as the same user
 *       can write this file: it is the tool's word about itself, never a
 *       proof (the pod shows it as what the tool says).
 *   live.synap.tool.<capabilityKey>
 *       its login item (`login-item.ts`). One the person turned off is
 *       reported as the tool `paused` ("turned off by you"), never re-enabled.
 *
 * `{tools}` is this computer's `{tools}` placeholder (`localPlaceholders`):
 * a login item arg can pass `{tools}/<capabilityKey>/settings.json`.
 *
 * FOLDERS: each `permissions.filesystem` path that names a folder setting
 * (`{setting:<key>}`) is filled and checked against the contract's folder
 * rules again (`folderPathProblem`). An `rw` folder is created if missing
 * (mode 0700) and proven writable; an `r` folder must exist and be readable,
 * and is never created or written. Free space is said. What "the tool may
 * write only there" can mean for a native program the runner does not
 * sandbox: the runner's OWN writes go only to `{tools}/<capabilityKey>/`,
 * `~/.synap/tools/logs/`, the login item file and those `rw` folders, and
 * verify checks them again. It does not confine the tool's process; macOS
 * (TCC) and the tool itself do.
 *
 * Every refusal the runner can make before the install happens in
 * {@link planToolSetup}, before any step runs: a block it cannot read, a
 * setting that cannot fill, a folder outside the contract, on a disk that is
 * not connected, or not writable / readable, a login item file Synap did not
 * write. What only the install can settle (the pinned program exists) is
 * checked after it.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../atomic-file.js";
import {
  installLoginItem,
  loginItemDisabled,
  loginItemLoaded,
  loginItemTarget,
  ownedFile,
  planLoginItem,
  removeLoginItem,
  type LoginItemDeps,
  type LoginItemPlan,
  type LoginItemTarget,
} from "./login-item.js";
import { redactSecrets, type PlaceholderValues, type ProcessResult } from "./tool.js";
import {
  capabilityKeyOk,
  computerBlocks,
  expandHome,
  fillComputerText,
  folderPathProblem,
  rawSettingsVersion,
  readFilesystemPermissions,
  readLoginItem,
  readSettingsDeclaration,
  settingRefs,
  type ComputerFillContext,
  type SettingsDeclaration,
} from "./tool-settings.js";
import { TOOL_STATE_REASON_MAX, TOOL_STATES, type FinishStep, type HostToolState, type LeasedLocation } from "./wire.js";

/** What the lease says about the installation. */
export interface ToolSetupInput {
  capabilityKey: string;
  /** The approved manifest snapshot. */
  manifest: Record<string, unknown>;
  /** `installation.settings` as leased; absent from a pod older than backend#1592. */
  settings?: Record<string, unknown>;
  settingsVersion?: number | null;
  /** `installation.locations` as leased (backend#1680); absent when it names no location. */
  locations?: Record<string, LeasedLocation>;
}

export interface ToolSetupContext {
  os: string;
  values: PlaceholderValues;
  run: LoginItemDeps["run"];
  uid?: number;
  /** systemctl's absolute path (tests); default: looked up. */
  systemctl?: string;
  /** Free MB on the disk holding a folder (default: statfs). */
  freeMb?: (dir: string) => number | undefined;
  sleep?: (ms: number) => Promise<void>;
}

/** `{tools}/<capabilityKey>`: the folder the runner keeps this tool's own files in. */
export function toolDataDir(values: PlaceholderValues, capabilityKey: string): string {
  if (!values.tools) throw new Error("this computer has no {tools} folder");
  if (!capabilityKeyOk(capabilityKey)) throw new Error(`${capabilityKey} is not a capability key this computer keeps files for`);
  return path.join(values.tools, capabilityKey);
}
export const settingsFileOf = (values: PlaceholderValues, key: string) => path.join(toolDataDir(values, key), "settings.json");
export const stateFileOf = (values: PlaceholderValues, key: string) => path.join(toolDataDir(values, key), "state.json");
export const locationsFileOf = (values: PlaceholderValues, key: string) => path.join(toolDataDir(values, key), "locations.json");

/** The login item's place for this capability on this computer, or null (Windows, a key that names none). */
export function loginTargetOf(input: Pick<ToolSetupInput, "capabilityKey">, ctx: Pick<ToolSetupContext, "os" | "values">): LoginItemTarget | null {
  const t = loginItemTarget(input.capabilityKey, ctx.os, ctx.values.home ?? os.homedir());
  return "error" in t ? null : t;
}

const lexists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * Is there anything to do here: the manifest declares settings or a login
 * item, OR a settings file or a login item of an earlier version is on this
 * computer (an update that drops both blocks must still remove them).
 */
export function hasToolSetup(input: ToolSetupInput, ctx: Pick<ToolSetupContext, "os" | "values">): boolean {
  const b = computerBlocks(input.manifest);
  if (b.settings != null || b.loginItem != null) return true;
  if (input.locations && Object.keys(input.locations).length > 0) return true;
  if (
    ctx.values.tools &&
    capabilityKeyOk(input.capabilityKey) &&
    (lexists(settingsFileOf(ctx.values, input.capabilityKey)) || lexists(locationsFileOf(ctx.values, input.capabilityKey)))
  )
    return true;
  const t = loginTargetOf(input, ctx);
  return !!t && lexists(t.file);
}

/** What this job will write: the settings file, the folders, the login item. */
export interface ToolSetupPlan {
  settingsFile: string;
  /** `{version, values}`; null when the manifest declares no settings (a stale file is removed). */
  settingsBody: { version: number; values: Record<string, unknown> } | null;
  locationsFile: string;
  /** `installation.locations` as leased (each entry's known fields only); null when none (a stale file is removed). */
  locationsBody: Record<string, LeasedLocation> | null;
  folders: Array<{ path: string; setting: string; access: "r" | "rw" }>;
  loginItem: LoginItemPlan | null;
  /** Where a login item of this capability lives here (null on an OS without one). */
  loginTarget: LoginItemTarget | null;
}

function freeDisk(dir: string): number | undefined {
  try {
    const s = fs.statfsSync(dir);
    return Math.floor((s.bavail * s.bsize) / (1024 * 1024));
  } catch {
    return undefined;
  }
}

/** A mounted disk's root (`/Volumes/X`, `/media/u/X`, `/run/media/u/X`, `/mnt/X`) for a path on one, else null. */
export function volumeRoot(p: string): string | null {
  const m = /^(\/Volumes\/[^/]+|\/run\/media\/[^/]+\/[^/]+|\/media\/[^/]+\/[^/]+|\/mnt\/[^/]+)(\/|$)/.exec(p);
  return m ? m[1]! : null;
}

/** The device a path is on, or null when it cannot be read (`stat().dev`). */
export function devOf(p: string): number | null {
  try {
    return fs.statSync(p).dev;
    // empty-ok: null is "cannot say", which the caller reads as not mounted (never as mounted).
  } catch {
    return null;
  }
}

/**
 * The disk root of a path on a removable or mounted disk (`volumeRoot`) when
 * that disk is NOT mounted, else null. Mounted means the root is a mount
 * point: on another device than its parent folder (`stat().dev`), so an
 * empty `/mnt/nas` or `/media/u/T7` left on the startup disk by an unplugged
 * disk is not taken for it. Not seen: a path outside those roots (a `/data`
 * whose disk did not mount is a plain folder of the startup disk; nothing
 * here can tell).
 */
export function unmountedVolume(p: string, dev: (p: string) => number | null = devOf): string | null {
  const vol = volumeRoot(p);
  if (!vol) return null;
  const own = dev(vol);
  const parent = dev(path.dirname(vol));
  return own === null || parent === null || own === parent ? vol : null;
}

/**
 * Can this folder be used, WITHOUT changing anything: on a connected disk, a
 * folder (not a file) if it exists; `rw`: writable, or creatable where its
 * nearest existing parent is writable; `r`: there and readable.
 */
export function checkFolder(dir: string, access: "r" | "rw"): void {
  const vol = unmountedVolume(dir);
  if (vol) throw new Error(`${dir} is on the disk ${vol}, which is not connected: connect it, then try again`);
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) throw new Error(`${dir} is a file, not a folder`);
    try {
      fs.accessSync(dir, access === "rw" ? fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK : fs.constants.R_OK | fs.constants.X_OK);
    } catch {
      throw new Error(`${dir} is not ${access === "rw" ? "writable" : "readable"}`);
    }
    return;
  }
  if (access === "r") throw new Error(`${dir} does not exist: the tool reads it, so it is never created`);
  let parent = path.dirname(dir);
  while (!fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
  try {
    if (!fs.statSync(parent).isDirectory()) throw new Error("not a folder");
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new Error(`${dir} cannot be created: ${parent} is not a writable folder`);
  }
}

/**
 * Read and fill everything BEFORE a step runs, so a refusal changes nothing
 * (see the header). Throws, naming what is wrong.
 */
export function planToolSetup(input: ToolSetupInput, ctx: ToolSetupContext): ToolSetupPlan {
  const declaration: SettingsDeclaration | null = readSettingsDeclaration(input.manifest);
  const values = input.settings ?? {};
  const home = ctx.values.home ?? os.homedir();
  const fill: ComputerFillContext = { placeholders: ctx.values, settings: { declaration, values, home } };
  const settingsBody = declaration ? { version: input.settingsVersion ?? rawSettingsVersion(input.manifest) ?? 1, values } : null;

  // Every folder value against the contract's folder rules again (`..`, too broad), whatever the pod checked.
  for (const f of declaration?.fields ?? []) {
    if (f.type !== "folder") continue;
    const v = Object.hasOwn(values, f.key) ? values[f.key] : f.default;
    if (v === undefined || v === null) continue;
    const bad = folderPathProblem(v);
    if (bad) throw new Error(`the setting ${f.key} must be ${bad}: refused`);
  }

  const tooBroad = new Set(["/", "/Users", "/home", path.resolve(home)]);
  const folders: ToolSetupPlan["folders"] = [];
  for (const entry of readFilesystemPermissions(input.manifest)) {
    const folderRef = settingRefs(entry.path).find((k) => declaration?.fields.find((f) => f.key === k)?.type === "folder");
    if (!folderRef) continue;
    const filled = fillComputerText(entry.path, fill);
    if (!path.isAbsolute(filled)) throw new Error(`the folder ${entry.path} is not an absolute path once filled (${filled})`);
    const resolved = path.resolve(expandHome(filled, home));
    if (tooBroad.has(resolved.replace(/\/+$/, "") || "/")) throw new Error(`the folder ${filled} is a whole disk or home folder: too broad for the tool, refused`);
    const access = entry.access === "r" ? "r" : "rw";
    checkFolder(resolved, access);
    folders.push({ path: resolved, setting: folderRef, access });
  }

  const target = ctx.os === "darwin" || ctx.os === "linux" ? loginItemTarget(input.capabilityKey, ctx.os, home) : null;
  const loginTarget = target && !("error" in target) ? target : null;
  const item = readLoginItem(input.manifest, ctx.os);
  let loginItem: LoginItemPlan | null = null;
  if (item) {
    if (!target || "error" in target) throw new Error(target && "error" in target ? target.error : `a login item is not written on ${ctx.os}`);
    const install = computerBlocks(input.manifest).install as Record<string, { bins?: Record<string, string> } | undefined> | undefined;
    loginItem = planLoginItem({
      target,
      item,
      bins: install?.[ctx.os]?.bins,
      fill,
      ...(ctx.os === "darwin" && ctx.values.tools ? { logFile: path.join(path.dirname(ctx.values.tools), "logs", `${input.capabilityKey}.login-item.log`) } : {}),
    });
  }
  // A file at the login item's path that Synap did not write: refused now, before any step.
  if (loginTarget) ownedFile(loginTarget);
  return {
    settingsFile: settingsFileOf(ctx.values, input.capabilityKey),
    settingsBody,
    locationsFile: locationsFileOf(ctx.values, input.capabilityKey),
    locationsBody: locationsBodyOf(input.locations),
    folders,
    loginItem,
    loginTarget,
  };
}

const SETTING_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * The lease's locations as the tool reads them: each entry with exactly the
 * fields of the contract (`LeasedLocation`), a key that is a setting key;
 * null when there are none. An entry the runner cannot read is refused (the
 * job fails before anything runs), never written half.
 */
export function locationsBodyOf(locations: Record<string, LeasedLocation> | undefined): Record<string, LeasedLocation> | null {
  if (locations === undefined || locations === null) return null;
  if (typeof locations !== "object" || Array.isArray(locations)) throw new Error("the lease's locations are not an object: refused");
  const out: Record<string, LeasedLocation> = {};
  const strOrNull = (v: unknown) => v === null || typeof v === "string";
  for (const [key, raw] of Object.entries(locations)) {
    const v = raw as unknown as Record<string, unknown> | null;
    if (!SETTING_KEY_RE.test(key) || !v || typeof v !== "object") throw new Error(`the lease's location ${JSON.stringify(key)} cannot be read: refused`);
    if (typeof v.computerId !== "string" || typeof v.path !== "string" || !strOrNull(v.computerName) || !strOrNull(v.location) || !strOrNull(v.libraryId)) {
      throw new Error(`the lease's location ${key} is not {computerId, computerName, path, location, libraryId}: refused`);
    }
    out[key] = {
      computerId: v.computerId,
      computerName: (v.computerName as string | null) ?? null,
      path: v.path,
      location: (v.location as string | null) ?? null,
      libraryId: (v.libraryId as string | null) ?? null,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Make a folder setting's folder ready. `rw`: created if missing (0700),
 * proven writable by creating (`wx`) and deleting a randomly named file. `r`:
 * only checked, never created or written. A folder on a disk that is not
 * connected is never created on the startup disk instead.
 */
export function prepareFolder(
  dir: string,
  freeMb: (d: string) => number | undefined = freeDisk,
  access: "r" | "rw" = "rw"
): { created: boolean; freeMb?: number } {
  const vol = unmountedVolume(dir);
  if (vol) throw new Error(`${dir} is on the disk ${vol}, which is not connected: connect it, then try again`);
  let created = false;
  if (access === "r") {
    checkFolder(dir, "r");
  } else {
    if (fs.existsSync(dir)) {
      if (!fs.statSync(dir).isDirectory()) throw new Error(`${dir} is a file, not a folder`);
    } else {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      created = true;
    }
    const probe = path.join(dir, `.synap-write-check-${randomBytes(6).toString("hex")}`);
    try {
      // Created exclusively (wx): never written through a file or a link planted there. It holds nothing.
      fs.closeSync(fs.openSync(probe, "wx", 0o600));
    } catch (err) {
      throw new Error(`${dir} is not writable: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
    removeProbe(probe);
  }
  const free = freeMb(dir);
  return { created, ...(free !== undefined ? { freeMb: free } : {}) };
}

/**
 * Remove a write probe. It was created, so the folder IS writable: a probe
 * that cannot be removed is left behind (it holds nothing) and says nothing
 * about the folder. Returns whether it is gone.
 */
export function removeProbe(probe: string): boolean {
  try {
    fs.rmSync(probe, { force: true });
    return true;
    // empty-ok: false is "left behind", said by the caller; the folder's verdict does not depend on it.
  } catch {
    return false;
  }
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB free`;

function loginDeps(ctx: ToolSetupContext): LoginItemDeps {
  return {
    run: ctx.run,
    uid: ctx.uid ?? process.getuid?.() ?? 0,
    ...(ctx.systemctl ? { systemctl: ctx.systemctl } : {}),
    ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
  };
}

/** Run one setup action as a finish step; a throw becomes a failed step and is thrown on. */
async function stepOf<T>(steps: FinishStep[], name: string, fn: () => T | Promise<T>, detail?: (out: T) => string | undefined): Promise<T> {
  const t0 = Date.now();
  try {
    const out = await fn();
    const d = detail?.(out);
    steps.push({ name, ok: true, durationMs: Date.now() - t0, ...(d ? { detail: d } : {}) });
    return out;
  } catch (err) {
    steps.push({ name, ok: false, detail: (err as Error).message.slice(0, 1000), durationMs: Date.now() - t0 });
    throw err;
  }
}

/** settings.json as approved: written only when its content (or its 0600 mode) differs. */
async function writeSettings(plan: ToolSetupPlan, steps: FinishStep[]): Promise<void> {
  if (plan.settingsBody) {
    const text = `${JSON.stringify(plan.settingsBody, null, 2)}\n`;
    let same = false;
    try {
      const st = fs.lstatSync(plan.settingsFile);
      same = st.isFile() && (st.mode & 0o777) === 0o600 && fs.readFileSync(plan.settingsFile, "utf8") === text;
    } catch {
      /* not there: write it */
    }
    if (same) return;
    await stepOf(steps, "settings: write settings.json", () => writeFileAtomic(plan.settingsFile, text, { mode: 0o600 }), () => plan.settingsFile);
    return;
  }
  if (lexists(plan.settingsFile))
    await stepOf(steps, "settings: remove settings.json (no settings declared)", () => fs.rmSync(plan.settingsFile, { force: true }), () => plan.settingsFile);
}

/**
 * locations.json brought to what THIS lease says, on any job of a tool
 * installation (a hosted verb included), so a library the pod made after the
 * install reaches the tool at the next job, not the next check. Only a lease
 * that carries `locations` (a pod older than backend#1680 says nothing, and
 * nothing is changed); `{}` or none named removes the file. Never fails the
 * job: a problem is a failed step with its reason.
 */
export async function refreshLocations(
  input: Pick<ToolSetupInput, "capabilityKey" | "locations">,
  values: PlaceholderValues,
  steps: FinishStep[],
  leased: boolean
): Promise<void> {
  if (!leased || !values.tools || !capabilityKeyOk(input.capabilityKey)) return;
  let body: Record<string, LeasedLocation> | null;
  try {
    body = locationsBodyOf(input.locations);
  } catch (err) {
    steps.push({ name: "settings: locations.json", ok: false, detail: (err as Error).message.slice(0, 1000) });
    return;
  }
  try {
    await writeLocations({ locationsFile: locationsFileOf(values, input.capabilityKey), locationsBody: body }, steps);
    // empty-ok: the failed write is already a failed step (stepOf); the job it rides on goes on.
  } catch {
    return;
  }
}

/** locations.json as leased: written only when its content (or its 0600 mode) differs; removed when there is none. */
async function writeLocations(plan: Pick<ToolSetupPlan, "locationsFile" | "locationsBody">, steps: FinishStep[]): Promise<void> {
  if (plan.locationsBody) {
    const text = `${JSON.stringify(plan.locationsBody, null, 2)}\n`;
    let same = false;
    try {
      const st = fs.lstatSync(plan.locationsFile);
      same = st.isFile() && (st.mode & 0o777) === 0o600 && fs.readFileSync(plan.locationsFile, "utf8") === text;
    } catch {
      /* not there: write it */
    }
    if (same) return;
    await stepOf(steps, "settings: write locations.json", () => writeFileAtomic(plan.locationsFile, text, { mode: 0o600 }), () => plan.locationsFile);
    return;
  }
  if (lexists(plan.locationsFile))
    await stepOf(steps, "settings: remove locations.json (no location)", () => fs.rmSync(plan.locationsFile, { force: true }), () => plan.locationsFile);
}

async function prepareFolders(plan: ToolSetupPlan, ctx: ToolSetupContext, steps: FinishStep[]): Promise<void> {
  for (const f of plan.folders) {
    await stepOf(
      steps,
      `folder: ${f.setting}`,
      () => prepareFolder(f.path, ctx.freeMb ?? freeDisk, f.access),
      (r) =>
        `${f.path}: ${[r.created ? "created" : "there", f.access === "rw" ? "writable" : "readable", r.freeMb !== undefined ? gb(r.freeMb) : "free space unknown"].join(", ")}`
    );
  }
}

/** The state a login item the person turned off reports. */
export function turnedOffState(osName: string): HostToolState {
  return { state: "paused", reason: osName === "darwin" ? "turned off by you in Login Items" : "turned off by you (systemctl --user disable)" };
}

export interface SetupApplied {
  /** The person turned the login item off: it was written, not started. */
  disabled: boolean;
  /** When the old program was gone and the new one about to start: a state written before is not the new program's. */
  startedAt?: number;
}

/**
 * After an install or an update whose check passed: the folders, then the
 * settings file, then the login item (written and (re)loaded), so the
 * program starts with its settings in place. A login item the manifest no
 * longer declares is stopped and removed. Throws (with the failed step in `steps`).
 */
export async function applyToolSetup(plan: ToolSetupPlan, ctx: ToolSetupContext, steps: FinishStep[]): Promise<SetupApplied> {
  await prepareFolders(plan, ctx, steps);
  await writeSettings(plan, steps);
  await writeLocations(plan, steps);
  const deps = loginDeps(ctx);
  if (plan.loginItem) {
    const item = plan.loginItem;
    const applied = await stepOf(
      steps,
      `login item ${item.name}`,
      async () => {
        if (!fs.existsSync(item.argv[0]!)) throw new Error(`its program ${item.argv[0]} is not there after the install`);
        return installLoginItem(item, deps);
      },
      (a) => a.step.name
    );
    return { disabled: applied.disabled, startedAt: applied.startedAt };
  }
  if (plan.loginTarget && lexists(plan.loginTarget.file)) {
    const target = plan.loginTarget;
    await stepOf(steps, `login item ${target.name}: no longer declared`, () => removeLoginItem(target, deps), (s) => s.name);
  }
  return { disabled: false };
}

/**
 * A verify: the settings file written again if it changed, the folders
 * checked (an `rw` one made again if gone), the login item checked LOADED
 * (never reloaded here: the pod decides to repair). One the person turned
 * off is not a failure: the tool reads paused. Returns why the tool is not
 * set up as approved, or null.
 */
export async function verifyToolSetup(plan: ToolSetupPlan, ctx: ToolSetupContext, steps: FinishStep[]): Promise<{ problem: string | null; turnedOff?: boolean }> {
  await prepareFolders(plan, ctx, steps);
  await writeSettings(plan, steps);
  await writeLocations(plan, steps);
  if (!plan.loginItem) return { problem: null };
  const item = plan.loginItem;
  const deps = loginDeps(ctx);
  const t0 = Date.now();
  const exists = fs.existsSync(item.file);
  const state = exists ? await loginItemLoaded(item, deps) : { loaded: false, detail: `${item.file} is missing` };
  if (!state.loaded && exists && (await loginItemDisabled(item, deps))) {
    steps.push({ name: `login item ${item.name}: turned off by you`, ok: true, detail: `${state.detail}; left off`, durationMs: Date.now() - t0 });
    return { problem: null, turnedOff: true };
  }
  steps.push({ name: `login item ${item.name}: ${state.loaded ? "loaded" : "not loaded"}`, ok: state.loaded, detail: state.detail, durationMs: Date.now() - t0 });
  return { problem: state.loaded ? null : `its login item ${item.name} is not loaded (${state.detail}): it will not start at sign-in` };
}

/**
 * Before a remove's running heartbeat: a login item file Synap did not write
 * is refused here, so nothing runs.
 */
export function checkRemovable(input: ToolSetupInput, ctx: Pick<ToolSetupContext, "os" | "values">): void {
  const t = loginTargetOf(input, ctx);
  if (t) ownedFile(t);
}

/** Does this remove have a login item to stop (declared for this OS, or a file there)? */
export function removeHasLoginItem(input: ToolSetupInput, ctx: Pick<ToolSetupContext, "os" | "values">): boolean {
  const t = loginTargetOf(input, ctx);
  if (!t) return false;
  return lexists(t.file) || readLoginItem(input.manifest, ctx.os) !== null;
}

/**
 * Before a remove's steps: stop the login item (by its label even when its
 * file is gone) and remove its file.
 */
export async function stopToolLoginItem(input: ToolSetupInput, ctx: ToolSetupContext, steps: FinishStep[]): Promise<void> {
  const target = loginTargetOf(input, ctx);
  if (!target || !removeHasLoginItem(input, ctx)) return;
  await stepOf(steps, `login item ${target.name}: stop and remove`, () => removeLoginItem(target, loginDeps(ctx)), (s) => s.name);
}

/** After a remove: the settings file, the locations and the tool's last state go with it. */
export function removeToolFiles(input: ToolSetupInput, ctx: Pick<ToolSetupContext, "values">, steps: FinishStep[]): void {
  if (!capabilityKeyOk(input.capabilityKey)) return;
  for (const file of [
    settingsFileOf(ctx.values, input.capabilityKey),
    locationsFileOf(ctx.values, input.capabilityKey),
    stateFileOf(ctx.values, input.capabilityKey),
  ]) {
    if (!lexists(file)) continue;
    fs.rmSync(file, { force: true });
    steps.push({ name: `remove ${path.basename(file)}`, ok: true, detail: file });
  }
}

/** The largest state.json the runner reads. */
export const STATE_FILE_MAX_BYTES = 16 * 1024;

const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|([+-])(\d{2}):?(\d{2}))$/;

/**
 * An ISO 8601 date-time as ONE form the pod reads (`toISOString`, UTC), or
 * null when it is not a real date-time: every field in range (no
 * 2026-02-30, no 24:00), an offset or Z required.
 */
export function normalizeSince(text: string): string | null {
  if (text.length > 64) return null;
  const m = ISO_DATE_TIME.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, number, number];
  const s = m[6] ? Number(m[6]) : 0;
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  let offsetMin = 0;
  if (m[8] !== "Z") {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return null;
    offsetMin = (m[9] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  const ms = Date.UTC(y, mo - 1, d, h, mi, s, m[7] ? Math.floor(Number(m[7]) * 1000) : 0) - offsetMin * 60_000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * The state the tool says it is in (`state.json`), as `toolState`, or why it
 * cannot be sent. Read safely: a regular file only (never a link, a FIFO or a
 * device; opened O_NOFOLLOW | O_NONBLOCK), at most 16 KB. `notBeforeMs`: a
 * file written before then is not this program's word.
 */
export function readToolState(file: string, notBeforeMs?: number): { state?: HostToolState; problem?: string } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return {};
  }
  if (!st.isFile()) return { problem: `${file} is not a regular file: its state was not read` };
  if (st.size > STATE_FILE_MAX_BYTES) return { problem: `${file} is over ${STATE_FILE_MAX_BYTES / 1024} KB: its state was not read` };
  if (notBeforeMs !== undefined && st.mtimeMs < notBeforeMs) return {};
  let text: string;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > STATE_FILE_MAX_BYTES) return { problem: `${file} is not a regular file of at most 16 KB: its state was not read` };
    const buf = Buffer.alloc(fst.size);
    const n = fs.readSync(fd, buf, 0, fst.size, 0);
    text = buf.subarray(0, n).toString("utf8");
  } catch (err) {
    return { problem: `${file} could not be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}): its state was not sent` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { problem: `${file} is not JSON (${(err as Error).message}): its state was not sent` };
  }
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (!(TOOL_STATES as readonly unknown[]).includes(r.state)) {
    return { problem: `${file} says state ${JSON.stringify(r.state)}, not one of ${TOOL_STATES.join(", ")}: its state was not sent` };
  }
  const state: HostToolState = { state: r.state as HostToolState["state"] };
  if (typeof r.reason === "string") {
    const reason = redactSecrets(r.reason).trim();
    if (reason) state.reason = reason.length > TOOL_STATE_REASON_MAX ? `${reason.slice(0, TOOL_STATE_REASON_MAX - 1)}…` : reason;
  }
  let problem: string | undefined;
  if (r.since !== undefined) {
    const since = typeof r.since === "string" ? normalizeSince(r.since) : null;
    if (since) state.since = since;
    else problem = `${file}: since ${JSON.stringify(r.since)} is not an ISO 8601 date-time with an offset: sent without it`;
  }
  return { state, ...(problem ? { problem } : {}) };
}
