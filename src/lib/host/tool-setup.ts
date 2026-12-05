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
 *       runner on install, update and verify (atomic, mode 0600), removed on
 *       uninstall. The tool reads it; it never writes it.
 *   {tools}/<capabilityKey>/state.json
 *       `{ "state": "running" | "paused" | "stopped", "reason"?: string,
 *       "since"?: ISO 8601 date-time with an offset }`, written by the TOOL
 *       whenever its state changes. The runner reads it at every verify and
 *       lifecycle finish and sends it as `toolState`; "stopped" with a reason
 *       is how a tool says "I stopped: only 2.8 GB free". After an install or
 *       an update only a state written since the job began is sent (an older
 *       one described the program that was replaced); a remove sends none.
 *   live.synap.tool.<capabilityKey>
 *       its login item (`login-item.ts`).
 *
 * `{tools}` is this computer's `{tools}` placeholder (`localPlaceholders`):
 * a login item arg can pass `{tools}/<capabilityKey>/settings.json`.
 *
 * FOLDERS: each `permissions.filesystem` path that names a folder setting
 * (`{setting:<key>}`) is filled, created if missing (mode 0700), written to
 * once to prove it is writable, and its free space is said. What "the tool
 * may write only there" can mean for a native program the runner does not
 * sandbox: the runner's OWN writes go only to `{tools}/<capabilityKey>/`, the
 * login item file and those folders, and verify checks them again. It does
 * not confine the tool's process; macOS (TCC) and the tool itself do.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../atomic-file.js";
import {
  installLoginItem,
  loginItemLoaded,
  loginItemTarget,
  ownedFile,
  planLoginItem,
  removeLoginItem,
  type LoginItemDeps,
  type LoginItemPlan,
  type LoginItemTarget,
} from "./login-item.js";
import type { PlaceholderValues, ProcessResult } from "./tool.js";
import {
  computerBlocks,
  fillComputerText,
  rawSettingsVersion,
  readFilesystemPermissions,
  readLoginItem,
  readSettingsDeclaration,
  settingRefs,
  type ComputerFillContext,
  type SettingsDeclaration,
} from "./tool-settings.js";
import { TOOL_STATE_REASON_MAX, TOOL_STATES, type FinishStep, type HostToolState } from "./wire.js";

/** What the lease says about the installation. */
export interface ToolSetupInput {
  capabilityKey: string;
  /** The approved manifest snapshot. */
  manifest: Record<string, unknown>;
  /** `installation.settings` as leased; absent from a pod older than backend#1592. */
  settings?: Record<string, unknown>;
  settingsVersion?: number | null;
}

export interface ToolSetupContext {
  os: string;
  values: PlaceholderValues;
  run: (argv: string[]) => Promise<ProcessResult>;
  uid?: number;
  /** Free MB on the disk holding a folder (default: statfs). */
  freeMb?: (dir: string) => number | undefined;
  sleep?: (ms: number) => Promise<void>;
}

/** `{tools}/<capabilityKey>`: the folder the runner keeps this tool's own files in. */
export function toolDataDir(values: PlaceholderValues, capabilityKey: string): string {
  if (!values.tools) throw new Error("this computer has no {tools} folder");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(capabilityKey)) throw new Error(`${capabilityKey} is not a capability key`);
  return path.join(values.tools, capabilityKey);
}
export const settingsFileOf = (values: PlaceholderValues, key: string) => path.join(toolDataDir(values, key), "settings.json");
export const stateFileOf = (values: PlaceholderValues, key: string) => path.join(toolDataDir(values, key), "state.json");

/** Does the manifest ask for anything here (settings, a login item, a folder setting)? */
export function hasToolSetup(manifest: Record<string, unknown> | null | undefined): boolean {
  const b = computerBlocks(manifest);
  return b.settings != null || b.loginItem != null;
}

/** What this job will write: the settings file, the folders, the login item. */
export interface ToolSetupPlan {
  settingsFile: string;
  /** `{version, values}`; null when the manifest declares no settings (a stale file is removed). */
  settingsBody: { version: number; values: Record<string, unknown> } | null;
  folders: Array<{ path: string; setting: string; access: string }>;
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

/**
 * Read and fill everything BEFORE a step runs, so a refusal changes nothing:
 * a block it cannot read, a setting that cannot fill (a control character, a
 * leading `-`, no value), a pinned program not declared, a login item file
 * Synap did not write.
 */
export function planToolSetup(input: ToolSetupInput, ctx: ToolSetupContext): ToolSetupPlan {
  const declaration: SettingsDeclaration | null = readSettingsDeclaration(input.manifest);
  const values = input.settings ?? {};
  const home = ctx.values.home ?? os.homedir();
  const fill: ComputerFillContext = {
    placeholders: ctx.values,
    settings: { declaration, values, home },
  };
  const settingsBody = declaration
    ? { version: input.settingsVersion ?? rawSettingsVersion(input.manifest) ?? 1, values }
    : null;

  const folders: ToolSetupPlan["folders"] = [];
  for (const entry of readFilesystemPermissions(input.manifest)) {
    const refs = settingRefs(entry.path);
    const folderRef = refs.find((k) => declaration?.fields.find((f) => f.key === k)?.type === "folder");
    if (!folderRef) continue;
    const filled = fillComputerText(entry.path, fill);
    if (!path.isAbsolute(filled)) throw new Error(`the folder ${entry.path} is not an absolute path once filled (${filled})`);
    folders.push({ path: filled, setting: folderRef, access: entry.access });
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
  return { settingsFile: settingsFileOf(ctx.values, input.capabilityKey), settingsBody, folders, loginItem, loginTarget };
}

/** A mounted disk's root (`/Volumes/X`, `/media/u/X`, `/run/media/u/X`, `/mnt/X`) for a path on one, else null. */
export function volumeRoot(p: string): string | null {
  const m = /^(\/Volumes\/[^/]+|\/run\/media\/[^/]+\/[^/]+|\/media\/[^/]+\/[^/]+|\/mnt\/[^/]+)(\/|$)/.exec(p);
  return m ? m[1]! : null;
}

/**
 * Make a folder setting's folder ready: created if missing (0700), proven
 * writable by writing a file there, its free space measured. A folder on a
 * disk that is not mounted is never created on the startup disk instead.
 */
export function prepareFolder(dir: string, freeMb: (d: string) => number | undefined = freeDisk): { created: boolean; freeMb?: number } {
  const vol = volumeRoot(dir);
  if (vol && !fs.existsSync(vol)) throw new Error(`${dir} is on the disk ${vol}, which is not connected: connect it, then try again`);
  let created = false;
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) throw new Error(`${dir} is a file, not a folder`);
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    created = true;
  }
  const probe = path.join(dir, `.synap-write-check-${process.pid}`);
  try {
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
  } catch (err) {
    throw new Error(`${dir} is not writable: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
  const free = freeMb(dir);
  return { created, ...(free !== undefined ? { freeMb: free } : {}) };
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB free`;

function loginDeps(ctx: ToolSetupContext): LoginItemDeps {
  return { run: ctx.run, uid: ctx.uid ?? process.getuid?.() ?? 0, ...(ctx.sleep ? { sleep: ctx.sleep } : {}) };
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

function writeSettings(plan: ToolSetupPlan, steps: FinishStep[]): Promise<unknown> {
  if (plan.settingsBody) {
    const body = plan.settingsBody;
    return stepOf(steps, "settings: write settings.json", () => writeFileAtomic(plan.settingsFile, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 }), () => plan.settingsFile);
  }
  if (fs.existsSync(plan.settingsFile))
    return stepOf(steps, "settings: remove settings.json (no settings declared)", () => fs.rmSync(plan.settingsFile, { force: true }), () => plan.settingsFile);
  return Promise.resolve();
}

async function prepareFolders(plan: ToolSetupPlan, ctx: ToolSetupContext, steps: FinishStep[]): Promise<void> {
  for (const f of plan.folders) {
    await stepOf(
      steps,
      `folder: ${f.setting}`,
      () => prepareFolder(f.path, ctx.freeMb ?? freeDisk),
      (r) => `${f.path}: ${[r.created ? "created" : "there", "writable", r.freeMb !== undefined ? gb(r.freeMb) : "free space unknown"].join(", ")}`
    );
  }
}

/**
 * After an install or an update whose check passed: the folders, then the
 * settings file, then the login item (written and (re)loaded), so the
 * program starts with its settings in place. A login item the manifest no
 * longer declares is removed. Throws (with the failed step in `steps`).
 */
export async function applyToolSetup(plan: ToolSetupPlan, ctx: ToolSetupContext, steps: FinishStep[]): Promise<void> {
  await prepareFolders(plan, ctx, steps);
  await writeSettings(plan, steps);
  const deps = loginDeps(ctx);
  if (plan.loginItem) {
    const item = plan.loginItem;
    await stepOf(steps, `login item ${item.name}`, async () => {
      if (!fs.existsSync(item.argv[0]!)) throw new Error(`its program ${item.argv[0]} is not there after the install`);
      const s = await installLoginItem(item, deps);
      return s.name;
    }, (name) => name);
  } else if (plan.loginTarget) {
    const target = plan.loginTarget;
    if (fs.existsSync(target.file)) await stepOf(steps, `login item ${target.name}: no longer declared, removed`, () => removeLoginItem(target, deps));
  }
}

/**
 * A verify: the settings file written again, the folders checked (and made
 * again if gone), the login item checked LOADED (never reloaded here: the pod
 * decides to repair). Returns why the tool is not set up as approved, or null.
 */
export async function verifyToolSetup(plan: ToolSetupPlan, ctx: ToolSetupContext, steps: FinishStep[]): Promise<string | null> {
  await prepareFolders(plan, ctx, steps);
  await writeSettings(plan, steps);
  if (!plan.loginItem) return null;
  const item = plan.loginItem;
  const t0 = Date.now();
  const exists = fs.existsSync(item.file);
  const state = exists ? await loginItemLoaded(item, loginDeps(ctx)) : { loaded: false, detail: `${item.file} is missing` };
  steps.push({ name: `login item ${item.name}: ${state.loaded ? "loaded" : "not loaded"}`, ok: state.loaded, detail: state.detail, durationMs: Date.now() - t0 });
  return state.loaded ? null : `its login item ${item.name} is not loaded (${state.detail}): it will not start at sign-in`;
}

/** Before a remove's steps: stop the login item and remove its file (one Synap did not write is refused). */
export async function stopToolLoginItem(input: ToolSetupInput, ctx: ToolSetupContext, steps: FinishStep[]): Promise<void> {
  if (ctx.os !== "darwin" && ctx.os !== "linux") return;
  const target = loginItemTarget(input.capabilityKey, ctx.os, ctx.values.home ?? os.homedir());
  if ("error" in target) return;
  const deps = loginDeps(ctx);
  if (!fs.existsSync(target.file) && !isSymlink(target.file)) return;
  await stepOf(steps, `login item ${target.name}: stop and remove`, () => removeLoginItem(target, deps));
}

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** After a remove: the settings file and the tool's last state go with it. */
export function removeToolFiles(input: ToolSetupInput, ctx: Pick<ToolSetupContext, "values">, steps: FinishStep[]): void {
  for (const file of [settingsFileOf(ctx.values, input.capabilityKey), stateFileOf(ctx.values, input.capabilityKey)]) {
    if (!fs.existsSync(file)) continue;
    fs.rmSync(file, { force: true });
    steps.push({ name: `remove ${path.basename(file)}`, ok: true, detail: file });
  }
}

/** An ISO 8601 date-time with an offset, as the pod's `since` reads it (zod `.datetime({ offset: true })`). */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)$/;

/**
 * The state the tool says it is in (`state.json`), as `toolState`, or why it
 * cannot be sent. `notBeforeMs`: a file written before then is not this
 * program's word (it described the one an install or update replaced).
 */
export function readToolState(file: string, notBeforeMs?: number): { state?: HostToolState; problem?: string } {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return {};
  }
  if (notBeforeMs !== undefined && st.mtimeMs < notBeforeMs) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return { problem: `${file} is not JSON (${(err as Error).message}): its state was not sent` };
  }
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (!(TOOL_STATES as readonly unknown[]).includes(r.state)) {
    return { problem: `${file} says state ${JSON.stringify(r.state)}, not one of ${TOOL_STATES.join(", ")}: its state was not sent` };
  }
  const state: HostToolState = { state: r.state as HostToolState["state"] };
  if (typeof r.reason === "string" && r.reason.trim()) {
    const reason = r.reason.trim();
    state.reason = reason.length > TOOL_STATE_REASON_MAX ? `${reason.slice(0, TOOL_STATE_REASON_MAX - 1)}…` : reason;
  }
  let problem: string | undefined;
  if (r.since !== undefined) {
    if (typeof r.since === "string" && r.since.length <= 64 && ISO_WITH_OFFSET.test(r.since) && Number.isFinite(Date.parse(r.since))) state.since = r.since;
    else problem = `${file}: since ${JSON.stringify(r.since)} is not an ISO date-time with an offset: sent without it`;
  }
  return { state, ...(problem ? { problem } : {}) };
}
