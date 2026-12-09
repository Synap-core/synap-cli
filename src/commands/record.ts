/**
 * synap record — Synap Recorder, the menu-bar app that records the windows of
 * the apps you chose while one of them is in front, and its sender. The
 * recorder is a capability (`screen-recorder`): the pod installs it on this Mac through the
 * one install flow, with its settings, and Synap's runner owns its login item
 * (`live.synap.tool.screen-recorder`). These commands are thin doors onto that:
 *
 *   synap record install [--storage …] [--library …]   ask the pod to install it here, with settings
 *   synap record config [set <key> <value>]             the settings: changed through the pod
 *   synap record start | stop                            turn its login item on / off (Login Items)
 *   synap record status                                  what records, what waits to be sent, and why
 *   synap record apps add|remove|list|defaults           the `apps` setting, through the pod
 *   synap record keep <minutes>                          buffer mode: send the last N minutes
 *   synap record send                                    one pass over the outbox
 *   synap record promote <clip>                          a library clip → a pod recording (Content OS)
 *
 * The app writes `<storage>/outbox/<name>.{mp4,json}` (that folder is only
 * the buffer); `send` stores each clip as a pod file and asks the pod's
 * `library.add` door to file it in the library at the `storeOn` location
 * (its computer downloads it; the pod deletes its copy once added, backend#1680),
 * and deletes the Mac's copy only once the pod confirms the row for these
 * bytes (D7). No computer reaches another. The worker (`synap worker`) runs `send` every minute while the
 * capability is installed (`lib/recorder/sender-loop.ts`). See
 * src/lib/recorder/*.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../utils/logger.js";
import { hubGet, renderHubError, resolveHubConfig } from "../lib/hub-client.js";
import { classifyProposalStatus, statusOf } from "./proposals-await.js";
import { getActivePodConfig } from "../lib/pod.js";
import { readJsonStrict, writeFileAtomic } from "../lib/atomic-file.js";
import {
  DEFAULT_APPS,
  DEFAULT_BROWSER,
  addApp,
  ensureRecorderDirs,
  ensureSettings,
  loadSettings,
  recorderPaths,
  removeApp,
  saveSettings,
  setSetting,
  type RecorderPaths,
  type RecorderSettings,
} from "../lib/recorder/settings.js";
import {
  APPS_LIST_FROM_VERSION,
  RECORDER_CAPABILITY,
  RECORDER_LOGIN_ITEM,
  SENDER_KEYS,
  TOOL_SETTING_KEYS,
  libraryLocationOf,
  loadRecorderConfig,
  parseLocation,
  toolSettingsFile,
  toolStateFile,
  type AppEntry,
  type RecorderConfig,
  type ToolValues,
} from "../lib/recorder/tool.js";
import {
  expireUnsent,
  listClips,
  moveToOutbox,
  pruneBuffer,
  pruneSent,
  readSendState,
  selectForKeep,
  sendPass,
  type Deliverer,
  type SendDeps,
  type SendResult,
} from "../lib/recorder/outbox.js";
import {
  classifyAddAnswer,
  libraryDoor,
  podMcp,
  resumeUpload,
  uploadClip,
  type LibraryDoor,
  type PendingUpload,
  type UploadOutcome,
  type UploadRequest,
} from "../lib/recorder/library-door.js";
import { resolveRecorderKey } from "../lib/recorder/key.js";
import { uploadRecording, afterRecordingApproval } from "../lib/recorder/recording-asset.js";
import {
  APP_LABEL,
  APP_NAME,
  SENDER_LABEL,
  isRecorderProcess,
  launchAgentPath,
  rsyncFrom,
  run,
  sha256File,
  sshRun,
} from "../lib/recorder/system.js";

interface Common {
  json?: boolean;
}

const fail = (e: unknown): never => {
  if (e instanceof Error && e.name !== "HubError" && e.name !== "HubNetworkError") log.error(e.message);
  else renderHubError(e);
  process.exit(1);
};

function requireMac(): void {
  if (process.platform !== "darwin") {
    log.error("Synap Recorder runs on macOS only.");
    process.exit(1);
  }
}

/** What the recorder reads: the capability's files when they exist, else the legacy file. */
function recorderConfig(): RecorderConfig {
  return loadRecorderConfig({ activePodUrl: () => getActivePodConfig()?.podUrl });
}

interface RecorderState {
  pid?: number;
  running?: boolean;
  phase?: string;
  app?: string;
  clip?: string;
  permission?: string;
  lastError?: string;
  updatedAt?: string;
  version?: string;
  clipsRoot?: string;
}

/** The app's detailed state (`~/.synap/recorder/state.json`): pid, phase, the clip being written. */
function readState(paths: RecorderPaths): RecorderState | null {
  if (!fs.existsSync(paths.state)) return null;
  return JSON.parse(fs.readFileSync(paths.state, "utf8")) as RecorderState;
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but is not ours. ESRCH: it is gone.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function domain(): string {
  return `gui/${process.getuid ? process.getuid() : 501}`;
}

// ─── the legacy install (before the capability) ───────────────────────────────

export interface LegacyRetireDeps {
  home: string;
  /** `launchctl bootout gui/<uid>/<label>`; true when it was loaded. */
  bootout: (label: string) => Promise<boolean>;
}

/**
 * Retire what `synap record install` / `start` set up before the recorder was
 * a capability: the two LaunchAgents (the app, `live.synap.recorder`, and the
 * sender every minute, `live.synap.recorder.sender`) are booted out and their
 * plists deleted, and the app copy in ~/Applications is removed (the runner
 * keeps its own under `{tools}`; two copies with one bundle id confuse the
 * Screen Recording permission). Only those exact paths: nothing else is
 * touched. Returns what it did, one line each.
 */
export async function retireLegacyInstall(deps: LegacyRetireDeps): Promise<string[]> {
  const done: string[] = [];
  for (const label of [APP_LABEL, SENDER_LABEL]) {
    // Booted out first, so the app finishes its open clip before its plist goes.
    if (await deps.bootout(label)) done.push(`stopped ${label}`);
    const plist = launchAgentPath(label, deps.home);
    if (fs.existsSync(plist)) {
      fs.rmSync(plist);
      done.push(`removed ${plist}`);
    }
  }
  const oldApp = path.join(recorderPaths(deps.home).appDir, APP_NAME);
  if (fs.existsSync(path.join(oldApp, "Contents", "MacOS", "SynapRecorder"))) {
    fs.rmSync(oldApp, { recursive: true, force: true });
    done.push(`removed ${oldApp}`);
  }
  return done;
}

async function bootoutLabel(label: string): Promise<boolean> {
  try {
    await run("/bin/launchctl", ["bootout", `${domain()}/${label}`], { timeoutMs: 30_000 });
    return true;
  } catch (err) {
    // `bootout` of an agent that is not loaded is the one expected failure.
    if (/No such process|Could not find service|not find|113/i.test((err as Error).message)) return false;
    throw err;
  }
}

async function loadedLabel(label: string): Promise<boolean> {
  try {
    await run("/bin/launchctl", ["print", `${domain()}/${label}`], { timeoutMs: 30_000 });
    return true;
  } catch (err) {
    if (/Could not find service|not find|113/i.test((err as Error).message)) return false;
    throw err;
  }
}

// ─── settings through the pod ─────────────────────────────────────────────────

/** A value as typed: JSON when it parses (`60`, `true`, `["com.apple.mail"]`), else the plain string. */
export function parseSettingValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * The settings a `config set` sends to the pod: one key of the capability's
 * (`TOOL_SETTING_KEYS`). A sender knob (`podUrl`, `key`, ...) is local and
 * answered with where it lives; anything else is refused before the pod is
 * asked (the pod would refuse it too, strictly).
 */
export function settingsChange(key: string, raw: string): Record<string, unknown> {
  if ((TOOL_SETTING_KEYS as readonly string[]).includes(key)) {
    const value = parseSettingValue(raw);
    // `null` clears a setting (the pod then applies its default).
    return { [key]: value };
  }
  const root = key.split(".")[0]!;
  if ((SENDER_KEYS as readonly string[]).includes(root)) {
    throw new Error(`${key} is the sender's own setting on this Mac, not the recorder's: it stays in ~/.synap/recorder.json (synap record config set ${key} <value> --local)`);
  }
  throw new Error(`${key} is not a recorder setting. Settings: ${TOOL_SETTING_KEYS.join(", ")}`);
}

/** Version 3's `apps` as entries (a bare string is `{app}`). */
function appEntries(values: ToolValues): AppEntry[] {
  return (values.apps ?? []).map((a) => (typeof a === "string" ? { app: a } : { ...a }));
}

/**
 * The apps setting after an add, in the shape of the settings version the
 * runner wrote (`version`). Up to version 2: `apps` + `windowTitles` (the same
 * app with a window title narrows it to those windows). From version 3: one
 * `apps` list of {app, titleEndsWith?} (an app added without a title records
 * every window of it).
 */
export function appsAfterAdd(values: ToolValues, bundleId: string, windowTitle?: string, version = 1): Pick<ToolValues, "apps" | "windowTitles"> {
  if (version >= APPS_LIST_FROM_VERSION) {
    const apps = appEntries(values);
    const same = (e: AppEntry) => e.app === bundleId && (e.titleEndsWith || undefined) === (windowTitle || undefined);
    if (!apps.some(same)) apps.push(windowTitle ? { app: bundleId, titleEndsWith: windowTitle } : { app: bundleId });
    return { apps };
  }
  const apps = [...((values.apps ?? []) as string[])];
  if (!apps.includes(bundleId)) apps.push(bundleId);
  let windowTitles = [...(values.windowTitles ?? [])];
  if (windowTitle && !windowTitles.some((t) => t.app === bundleId && t.title === windowTitle)) {
    windowTitles = [...windowTitles, { app: bundleId, title: windowTitle }];
  }
  return { apps, windowTitles };
}

/**
 * From version 3 an app added WHOLE next to its title filters records every window of it (the whole entry wins, in
 * the app and in `rulesFromTool`): said, never a silent widening. Null when nothing widens.
 */
export function wideningNote(values: ToolValues, bundleId: string, windowTitle: string | undefined, version = 1): string | null {
  if (version < APPS_LIST_FROM_VERSION || windowTitle) return null;
  const titles = appEntries(values)
    .filter((e) => e.app === bundleId && e.titleEndsWith)
    .map((e) => `"${e.titleEndsWith}"`);
  if (titles.length === 0) return null;
  return `${bundleId} will record EVERY window: added whole, it no longer keeps to the windows titled ${titles.join(", ")}. To keep only those, remove it and add it again with --window.`;
}

/** The apps setting after a remove, in the shape of the runner's settings version; null when nothing matched (said, never a silent success). */
export function appsAfterRemove(values: ToolValues, bundleId: string, windowTitle?: string, version = 1): Pick<ToolValues, "apps" | "windowTitles"> | null {
  if (version >= APPS_LIST_FROM_VERSION) {
    const apps = appEntries(values);
    // With a title: that one entry (the app's last title gone, the app goes with it). Without: every entry of the app.
    const hit = (e: AppEntry) => e.app === bundleId && (windowTitle === undefined || e.titleEndsWith === windowTitle);
    const kept = apps.filter((e) => !hit(e));
    return kept.length === apps.length ? null : { apps: kept };
  }
  const apps = (values.apps ?? []) as string[];
  const titles = values.windowTitles ?? [];
  if (windowTitle !== undefined) {
    const kept = titles.filter((t) => !(t.app === bundleId && t.title === windowTitle));
    if (kept.length === titles.length) return null;
    // The app's last title gone: the app goes too (it would otherwise widen to every window).
    const stillNarrowed = kept.some((t) => t.app === bundleId);
    return { apps: stillNarrowed ? apps : apps.filter((a) => a !== bundleId), windowTitles: kept };
  }
  if (!apps.includes(bundleId)) return null;
  return { apps: apps.filter((a) => a !== bundleId), windowTitles: titles.filter((t) => t.app !== bundleId) };
}

/** The suggested apps (DEFAULT_APPS) added to `values`, in the shape of the runner's settings version. */
export function defaultAppsValues(version = 1, values: ToolValues = version >= APPS_LIST_FROM_VERSION ? { apps: [] } : { apps: [], windowTitles: [] }): Pick<ToolValues, "apps" | "windowTitles"> {
  let v: ToolValues = values;
  for (const a of DEFAULT_APPS) v = { ...v, ...appsAfterAdd(v, a.bundleId, a.windowTitle, version) };
  return version >= APPS_LIST_FROM_VERSION ? { apps: v.apps } : { apps: v.apps, windowTitles: v.windowTitles };
}

/** Ask the pod for an action on this Mac's recorder (install / update), with settings; run it here. */
async function askPod(action: "install" | "update", settings: Record<string, unknown>): Promise<boolean> {
  const { toolsAction } = await import("./computer-tools.js");
  return toolsAction(action, RECORDER_CAPABILITY, { settings });
}

// ─── install ──────────────────────────────────────────────────────────────────

export interface InstallOpts {
  /** The storage folder (where clips wait on this Mac). */
  storage?: string;
  /** The id of the library the clips are sent to. */
  library?: string;
  mode?: string;
  /** Record the suggested apps. */
  defaultApps?: boolean;
}

/** The settings an install asks for: only what the person gave (the pod fills the defaults). */
export function installSettings(opts: InstallOpts): Record<string, unknown> {
  return {
    ...(opts.storage ? { storage: opts.storage } : {}),
    ...(opts.library ? { library: opts.library } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
    // --default-apps sends no apps: the catalog's default IS the suggested list (DEFAULT_APPS) in every settings
    // version, and before the install this Mac cannot know which version the pod will install (v2 ids + windowTitles,
    // v3 one list of {app, titleEndsWith}); a value in the other shape would be refused.
  };
}

/**
 * `synap record install`: ask the pod to install the `screen-recorder`
 * capability on this Mac with these settings (the one install flow: the pod
 * records it, the runner downloads the pinned app, checks its signature,
 * writes its settings and login item). Then retire a recorder set up before
 * the capability.
 */
export async function recordInstall(opts: InstallOpts): Promise<void> {
  requireMac();
  try {
    // The earlier install's recorder goes FIRST: it holds the app lock, and the runner starts the new login item
    // during the install below (the new copy waits up to 30 s for the lock, then exits 75 and launchd retries).
    for (const line of await retireLegacyInstall({ home: os.homedir(), bootout: bootoutLabel })) log.dim(`Earlier install: ${line}`);
    const ok = await askPod("install", installSettings(opts));
    if (!ok) {
      process.exitCode = 1;
      return;
    }
    if (opts.library) clearLibraryPin(recorderPaths());
    log.blank();
    log.info("First time only: macOS asks to let Synap Recorder record the screen.");
    log.dim("System Settings › Privacy & Security › Screen Recording: turn Synap Recorder on, then reopen it.");
    log.dim("Its state (recording, paused, stopped and why) shows on this computer's page in Synap, and in synap record status.");
  } catch (e) {
    fail(e);
  }
}

// ─── start / stop ─────────────────────────────────────────────────────────────

/**
 * Start: turn the capability's login item back on (`launchctl enable`, then
 * `bootstrap` when it is not loaded, `kickstart` when it is loaded but quit).
 * Synap's runner wrote it at install; this never writes one.
 */
export async function recordStart(): Promise<void> {
  requireMac();
  try {
    const plist = launchAgentPath(RECORDER_LOGIN_ITEM);
    if (!fs.existsSync(plist)) {
      throw new Error("Synap Recorder is not installed from Synap on this Mac: run `synap record install` (or install it from this computer's page).");
    }
    for (const line of await retireLegacyInstall({ home: os.homedir(), bootout: bootoutLabel })) log.dim(`Earlier install: ${line}`);
    await run("/bin/launchctl", ["enable", `${domain()}/${RECORDER_LOGIN_ITEM}`], { timeoutMs: 30_000 });
    if (await loadedLabel(RECORDER_LOGIN_ITEM)) {
      // Loaded but quit from its menu (a clean exit is not restarted): start it now.
      await run("/bin/launchctl", ["kickstart", `${domain()}/${RECORDER_LOGIN_ITEM}`], { timeoutMs: 30_000 });
    } else {
      await run("/bin/launchctl", ["bootstrap", domain(), plist], { timeoutMs: 30_000 });
    }
    log.success("Synap Recorder runs, and starts at login. The worker on this Mac sends its clips every minute.");
  } catch (e) {
    fail(e);
  }
}

/**
 * What the sender still needs before it can send (empty: ready). The clips
 * travel through the pod: a library destination needs only its library
 * (`noLibrary`: why the capability has none yet).
 */
export function destinationGaps(settings: RecorderSettings, source: RecorderConfig["source"] = "legacy", noLibrary?: string): string[] {
  const gaps: string[] = [];
  if (!settings.podUrl) gaps.push("No pod (synap record config set podUrl <url> --local)");
  const d = settings.destination;
  if (d.kind === "library" && !d.libraryId) {
    gaps.push(
      source === "tool"
        ? `No library: ${noLibrary || "no place is chosen for the clips"} (choose where they go: synap record config set storeOn '{"computerId":"…","path":"/…"}', or this computer's page)`
        : "No library (synap record config set destination.libraryId <id>)"
    );
  }
  return gaps;
}

/**
 * Stop: turn the login item off (`launchctl disable` + `bootout`), the way
 * Login Items does: Synap's runner then reads it as paused ("turned off by
 * you") and never starts it again on an update. The app finishes its open
 * clip; the worker keeps sending what is in the outbox.
 */
export async function recordStop(): Promise<void> {
  requireMac();
  try {
    await run("/bin/launchctl", ["disable", `${domain()}/${RECORDER_LOGIN_ITEM}`], { timeoutMs: 30_000 });
    const was = await bootoutLabel(RECORDER_LOGIN_ITEM);
    log.success(was ? "Stopped Synap Recorder (its open clip is finished and sent)." : "Synap Recorder was not running.");
    log.dim("It stays off at login until `synap record start`. Clips already recorded are still sent.");
  } catch (e) {
    fail(e);
  }
}

// ─── status ───────────────────────────────────────────────────────────────────

export async function recordStatus(opts: Common): Promise<void> {
  try {
    const config = recorderConfig();
    const { settings, paths } = config;
    const state = readState(recorderPaths());
    const running = alive(state?.pid) && state?.running !== false;
    const { readToolState } = await import("../lib/host/tool-setup.js");
    const tool = config.source === "tool" ? readToolState(toolStateFile()) : null;
    const outbox = listClips(paths.outbox);
    const waiting = outbox.clips.map((c) => ({ name: c.name, state: readSendState(c.dir, c.name) }));
    const buffered = listClips(paths.buffer).clips.length;
    const sent = fs.existsSync(paths.ledger) ? fs.readFileSync(paths.ledger, "utf8").split("\n").filter(Boolean).length : 0;
    let key: string;
    try {
      key = (await resolveRecorderKey(settings)).describe;
    } catch (err) {
      key = `none: ${(err as Error).message}`;
    }
    const loginItem = process.platform === "darwin" ? await loadedLabel(RECORDER_LOGIN_ITEM) : false;
    const legacyAgents = process.platform === "darwin" ? (await loadedLabel(APP_LABEL)) || (await loadedLabel(SENDER_LABEL)) : false;
    const expireBefore = Date.now() - settings.expireUnsentDays * 86_400_000;
    const expiring = waiting.filter((w) => w.state?.stage === "refused" || w.state?.stage === "proposed").map((w) => w.name);
    const unfinished = fs.existsSync(paths.unfinished) ? fs.readdirSync(paths.unfinished).length : 0;
    const sender = readJsonStrict<SenderStatus>(senderStatusFile(paths));
    const report = {
      source: config.source,
      settingsFile: config.source === "tool" ? toolSettingsFile() : paths.settings,
      toolState: tool?.state ?? null,
      toolStateProblem: tool?.problem ?? null,
      running,
      state,
      loginItem,
      legacyAgents,
      storage: config.storage ?? paths.root,
      mode: settings.mode,
      apps: settings.apps,
      destination: settings.destination,
      key,
      outbox: waiting,
      skipped: outbox.skipped,
      buffered,
      sent,
      gaps: destinationGaps(settings, config.source, config.noLibrary),
      expiring,
      expireBefore: new Date(expireBefore).toISOString(),
      unfinished,
      sender,
      senderRecent: Boolean(sender?.lastAttemptAt && Date.now() - Date.parse(sender.lastAttemptAt) < 10 * 60_000),
    };
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    log.heading("Synap Recorder");
    if (config.source === "legacy") {
      log.warn("Installed before the recorder was a capability: run `synap record install` to move it under Synap's install flow.");
    }
    if (tool?.state) {
      const s = tool.state;
      log.info(`State: ${s.state}${s.reason ? `: ${s.reason}` : ""}${s.since ? ` (since ${s.since})` : ""}`);
    } else if (tool?.problem) {
      log.warn(`State: unreadable (${tool.problem})`);
    }
    log.info(`Now: ${running ? `${state?.phase ?? "running"}${state?.app ? `, ${state.app}` : ""}` : "not running"}`);
    if (state?.lastError) log.warn(`Last problem: ${state.lastError}`);
    log.info(`At login: ${loginItem ? "yes" : "no"}${legacyAgents ? " (an earlier install's agents are loaded too: synap record install retires them)" : ""}`);
    log.info(`Storage: ${report.storage}`);
    log.info(`Mode: ${settings.mode}${settings.mode === "buffer" ? ` (last ${settings.bufferMinutes} min, ${buffered} clip(s) kept)` : ""}`);
    log.info(`Apps: ${settings.apps.length ? settings.apps.map(appLabel).join(", ") : "none yet (synap record apps defaults)"}`);
    for (const gap of report.gaps) log.warn(gap);
    if (unfinished) log.warn(`${unfinished} unfinished file(s) from a crash kept in ${paths.unfinished} (not sent).`);
    if (expiring.length) {
      log.warn(`${expiring.length} clip(s) refused or waiting for approval are deleted ${settings.expireUnsentDays} days after they were recorded.`);
    }
    const dest = settings.destination;
    log.info(
      dest.kind === "library"
        ? `Destination: library ${dest.libraryId || "not set"} (through the pod)`
        : `Destination: the pod (space ${dest.workspaceId})`
    );
    log.info(`Key: ${key}`);
    log.info(`Sent: ${sent} · waiting: ${waiting.length}`);
    if (report.sender?.problem) log.warn(`The sender's last pass (${report.sender.lastAttemptAt}): ${report.sender.problem}`);
    else if (waiting.length && !report.senderRecent) {
      log.warn(`${waiting.length} clip(s) wait and no send pass ran in 10 min: the sender is not running (synap worker install, or synap record send)`);
    }
    for (const w of waiting) {
      const s = w.state;
      const why = !s
        ? "not tried yet"
        : s.stage === "proposed"
          ? `waits for your approval (${s.reviewUrl ?? s.proposalId})`
          : s.stage === "refused"
            ? `refused: ${s.lastError} (retry: synap record send --retry)`
            : s.stage === "held"
              ? `waits (kept, never expired): ${s.lastError}; tried again after ${s.nextAttemptAt}`
            : s.lastError
              ? `${s.stage}, retried after ${s.nextAttemptAt}: ${s.lastError}`
              : s.stage;
      log.dim(`${w.name}: ${why}`);
    }
    for (const s of outbox.skipped) log.dim(`${s.name}: skipped (${s.result === "skipped" ? s.reason : ""})`);
  } catch (e) {
    fail(e);
  }
}

function appLabel(a: RecorderSettings["apps"][number]): string {
  const who = a.bundleId === DEFAULT_BROWSER ? "the default browser" : a.name ?? a.bundleId;
  return a.windowTitle ? `${who} (windows titled "${a.windowTitle}")` : who;
}

// ─── apps ─────────────────────────────────────────────────────────────────────

export function recordAppsList(opts: Common): void {
  try {
    const settings = recorderConfig().settings;
    if (opts.json) {
      console.log(JSON.stringify(settings.apps, null, 2));
      return;
    }
    if (settings.apps.length === 0) log.info("No app is recorded: synap record apps add <bundle id or app name>");
    for (const a of settings.apps) {
      log.info(`${appLabel(a)}  ${a.bundleId === DEFAULT_BROWSER ? "" : a.bundleId}`.trimEnd());
    }
  } catch (e) {
    fail(e);
  }
}

/** A bundle id as given, or the one macOS knows for an app name ("Mail" → com.apple.mail). */
export async function resolveBundleId(idOrName: string): Promise<{ bundleId: string; name?: string }> {
  if (idOrName === DEFAULT_BROWSER || /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(idOrName)) return { bundleId: idOrName };
  if (process.platform !== "darwin") throw new Error(`"${idOrName}" is not a bundle id (e.g. com.apple.mail)`);
  if (!/^[\p{L}\p{N} ._-]+$/u.test(idOrName)) throw new Error(`not an app name: ${idOrName}`);
  const { stdout } = await run("osascript", ["-e", `id of application "${idOrName}"`], { timeoutMs: 15_000 });
  const bundleId = stdout.trim();
  if (!bundleId) throw new Error(`macOS knows no app named "${idOrName}"`);
  return { bundleId, name: idOrName };
}

export async function recordAppsAdd(idOrName: string, opts: { window?: string; name?: string }): Promise<void> {
  try {
    const resolved = await resolveBundleId(idOrName);
    const config = recorderConfig();
    if (config.source === "tool") {
      const values = config.values ?? {};
      const change = appsAfterAdd(values, resolved.bundleId, opts.window, config.version);
      const widened = wideningNote(values, resolved.bundleId, opts.window, config.version);
      if (widened) log.warn(widened);
      if (!(await askPod("update", change))) process.exitCode = 1;
      return;
    }
    const rule = {
      bundleId: resolved.bundleId,
      ...(opts.name ?? resolved.name ? { name: opts.name ?? resolved.name } : {}),
      ...(opts.window ? { windowTitle: opts.window } : {}),
    };
    const next = saveSettings(addApp(loadSettings(), rule));
    log.success(`Recording ${appLabel(rule)} (${next.apps.length} rule(s)).`);
  } catch (e) {
    fail(e);
  }
}

export async function recordAppsDefaults(): Promise<void> {
  try {
    const config = recorderConfig();
    if (config.source === "tool") {
      if (!(await askPod("update", defaultAppsValues(config.version, config.values ?? {})))) process.exitCode = 1;
      return;
    }
    let settings = loadSettings();
    for (const rule of DEFAULT_APPS) settings = addApp(settings, rule);
    saveSettings(settings);
    log.success(`Recording ${DEFAULT_APPS.map(appLabel).join(", ")}.`);
  } catch (e) {
    fail(e);
  }
}

export async function recordAppsRemove(idOrName: string, opts: { window?: string }): Promise<void> {
  try {
    const config = recorderConfig();
    if (config.source === "tool") {
      const { bundleId } = await resolveBundleId(idOrName);
      const change = appsAfterRemove(config.values ?? {}, bundleId, opts.window, config.version);
      if (!change) {
        log.error(`No recorded app matches "${idOrName}"${opts.window ? ` with window "${opts.window}"` : ""}: see synap record apps list`);
        process.exit(1);
      }
      if (!(await askPod("update", change))) process.exitCode = 1;
      return;
    }
    const { settings, removed } = removeApp(loadSettings(), idOrName, opts.window);
    if (removed.length === 0) {
      log.error(`No recorded app matches "${idOrName}"${opts.window ? ` with window "${opts.window}"` : ""}: see synap record apps list`);
      process.exit(1);
    }
    saveSettings(settings);
    log.success(`No longer recording: ${removed.map(appLabel).join(", ")}`);
  } catch (e) {
    fail(e);
  }
}

// ─── config ───────────────────────────────────────────────────────────────────

export function recordConfig(opts: Common & { path?: boolean }): void {
  try {
    const config = recorderConfig();
    const file = config.source === "tool" ? toolSettingsFile() : config.paths.settings;
    if (opts.path) {
      console.log(file);
      return;
    }
    if (config.source === "tool") {
      console.log(JSON.stringify(config.values, null, 2));
      if (!opts.json) log.dim(`${file} (written by Synap from the settings you approved) · change one: synap record config set <key> <value>`);
      return;
    }
    const settings = ensureSettings(config.paths);
    console.log(JSON.stringify(settings, null, 2));
    if (!opts.json) log.dim(`${file} · this recorder predates the capability: synap record install moves it to Synap's install flow`);
  } catch (e) {
    fail(e);
  }
}

/**
 * `config set <key> <value>`: a recorder setting is asked of the pod (an
 * update of this Mac's installation with that one setting; the pod merges it
 * over the others and the runner rewrites the settings file). `--local` sets
 * one of the sender's own knobs in ~/.synap/recorder.json, as before.
 */
export async function recordConfigSet(key: string, value: string, opts: { local?: boolean } = {}): Promise<void> {
  try {
    const config = recorderConfig();
    if (opts.local || config.source === "legacy") {
      if (config.source === "tool" && !(SENDER_KEYS as readonly string[]).includes(key.split(".")[0]!)) {
        throw new Error(`${key} is a recorder setting: it changes through Synap (synap record config set ${key} <value>, without --local)`);
      }
      const next = saveSettings(setSetting(ensureSettings(), key, value));
      const shown = key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], next);
      log.success(`${key} = ${JSON.stringify(shown)}`);
      return;
    }
    if (!(await askPod("update", settingsChange(key, value)))) {
      process.exitCode = 1;
      return;
    }
    // A library named again is the person accepting where it is now (`pinLibraryLocation`).
    if (key === "library") clearLibraryPin(recorderPaths());
  } catch (e) {
    fail(e);
  }
}

// ─── send ─────────────────────────────────────────────────────────────────────

/**
 * One sender at a time (the launchd agent and a manual `send`). A lock whose
 * process is alive is never taken over, however long it has run (a big clip
 * over a slow link); a dead holder's lock is replaced. Released only while
 * it still names this process.
 */
export function takeLock(lock: string): (() => void) | null {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const mine = String(process.pid);
  try {
    fs.writeFileSync(lock, mine, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    if (alive(Number(fs.readFileSync(lock, "utf8").trim()))) return null;
    // The holder is gone. Move its lock aside (one rename of it can win),
    // check what was moved is really dead (another sender may have taken
    // the lock meanwhile: give it back), then create ours exclusively.
    const aside = `${lock}.${mine}`;
    try {
      fs.renameSync(lock, aside);
    } catch (moveErr) {
      if ((moveErr as NodeJS.ErrnoException).code === "ENOENT") return null; // someone else moved it first
      throw moveErr;
    }
    if (alive(Number(fs.readFileSync(aside, "utf8").trim()))) {
      fs.renameSync(aside, lock);
      return null;
    }
    fs.rmSync(aside, { force: true });
    try {
      fs.writeFileSync(lock, mine, { flag: "wx" });
    } catch (again) {
      if ((again as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw again;
    }
  }
  return () => {
    if (fs.existsSync(lock) && fs.readFileSync(lock, "utf8").trim() === mine) fs.rmSync(lock, { force: true });
  };
}

/** Where the library's clips went the first time: `~/.synap/recorder/library-pin.json`. */
export const libraryPinFile = (paths: RecorderPaths) => path.join(paths.root, "library-pin.json");

export function clearLibraryPin(paths: RecorderPaths): void {
  fs.rmSync(libraryPinFile(paths), { force: true });
}

/**
 * `synap record promote` only (the sender sends through the pod since backend#1680 and reaches no computer):
 * promote still fetches a clip over SSH from the library's computer. Clips are read only where they went the first
 * time (lead's default; there is no pod door listing the person's
 * computers that a computer key may read). The first location read for a library is pinned; a later different one
 * is REFUSED and reported (sender.json, the recorder's state, `synap record status`), never followed. Naming the
 * library again (`synap record config set library <id>`, or `install --library`) accepts its new place.
 */
export function pinLibraryLocation(file: string, settings: RecorderSettings): void {
  const d = settings.destination;
  if (d.kind !== "library" || !d.libraryId) return;
  const now = { libraryId: d.libraryId, host: d.sshHost, path: d.path };
  const pinned = readJsonStrict<{ libraryId?: string; host?: string; path?: string }>(file);
  if (pinned && pinned.libraryId === now.libraryId) {
    if (pinned.host === now.host && pinned.path === now.path) return;
    throw new Error(
      `library ${d.libraryId} moved from ${pinned.host}:${pinned.path} to ${now.host}:${now.path}: not followed. ` +
        `If that computer is yours, accept it: synap record config set library ${d.libraryId}`
    );
  }
  writeFileAtomic(file, JSON.stringify({ ...now, pinnedAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
}

/** The sender's last pass, read by the recorder app (`senderProblem`) and by `synap record status`. */
export interface SenderStatus {
  lastAttemptAt?: string;
  lastOkAt?: string;
  problem?: string;
}
export const senderStatusFile = (paths: RecorderPaths) => path.join(paths.root, "sender.json");

export function writeSenderStatus(paths: RecorderPaths, outcome: { ok: true } | { problem: string }, now = new Date()): SenderStatus {
  let before: SenderStatus = {};
  try {
    before = readJsonStrict<SenderStatus>(senderStatusFile(paths)) ?? {};
    // empty-ok: a broken status file is replaced by this pass's own word, which is the point of writing it.
  } catch {
    before = {};
  }
  const at = now.toISOString();
  const next: SenderStatus =
    "ok" in outcome ? { lastAttemptAt: at, lastOkAt: at } : { lastAttemptAt: at, ...(before.lastOkAt ? { lastOkAt: before.lastOkAt } : {}), problem: outcome.problem.slice(0, 300) };
  writeFileAtomic(senderStatusFile(paths), JSON.stringify(next) + "\n", { mode: 0o600 });
  return next;
}

/** `synap_get_entity` through the pod's MCP door: the library's location (promote) and its space (the upload). */
async function getEntityVia(mcp: ReturnType<typeof podMcp>, entityId: string): Promise<unknown> {
  const res = await mcp.call("synap_get_entity", { entityId });
  if (res.isError) throw new Error(`the pod did not read library ${entityId}: ${res.text.slice(0, 200)}`);
  try {
    return JSON.parse(res.text);
  } catch {
    throw new Error(`the pod answered something that is not JSON for library ${entityId}`);
  }
}

/**
 * `synap record promote` only: a capability install names its library by id;
 * promote fetches a clip over SSH from that library's location
 * (`<computer>:<path>`, its `library` role), read from the pod each time.
 * The computer part is the ssh host (the same name the person's ssh knows,
 * e.g. `example-server`). Throws when the library cannot be read or is not on a
 * computer: the clips then wait.
 */
export async function withLibraryLocation(settings: RecorderSettings, getEntity: (id: string) => Promise<unknown>): Promise<RecorderSettings> {
  const d = settings.destination;
  if (d.kind !== "library" || !d.libraryId || (d.sshHost && d.path)) return settings;
  const found = libraryLocationOf(await getEntity(d.libraryId));
  if ("problem" in found) throw new Error(`library ${d.libraryId} cannot take clips: ${found.problem}`);
  const where = parseLocation(found.location);
  if (!where) throw new Error(`library ${d.libraryId}'s location (${found.location}) is not <computer>:/path`);
  return { ...settings, destination: { ...d, sshHost: where.host, path: where.path } };
}

/**
 * The space a clip's pod file is stored in: the library entity's space, else
 * the space a pod-wide library is filed for (`homeWorkspaceId`), from
 * `synap_get_entity`. Null when it has neither: the upload is then not made
 * (the clip waits, said why), never stored in whatever space an agent's focus
 * would pick (lead's default, wave d7da2a59).
 */
export function libraryWorkspaceOf(entity: unknown): string | null {
  type Row = { workspaceId?: unknown; homeWorkspaceId?: unknown };
  const e = (entity ?? {}) as Row & { entity?: Row };
  for (const id of [e.workspaceId, e.entity?.workspaceId, e.homeWorkspaceId, e.entity?.homeWorkspaceId]) {
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/**
 * What the APPROVED `library.add` run answered (the proposal's
 * `data.runResult`, GET /proposals/:id): its row, or its host job to poll.
 * Throws while the pod has not recorded it (the next pass asks again).
 */
export function approvedRunOf(res: unknown, proposalId: string): Record<string, unknown> {
  const r = (res ?? {}) as Record<string, unknown>;
  const row = (r.proposal && typeof r.proposal === "object" ? r.proposal : r) as Record<string, unknown>;
  const data = (row.data && typeof row.data === "object" ? row.data : {}) as Record<string, unknown>;
  const run = data.runResult;
  if (!run || typeof run !== "object" || Array.isArray(run)) {
    throw new Error(`proposal ${proposalId} was approved, but the pod does not say what its run did yet`);
  }
  return run as Record<string, unknown>;
}

/** The file a proposal of `synap_store_file` made, once the person approved it (`landed`); throws until the pod says. */
export function landedFileOf(res: unknown, proposalId: string): string {
  const r = (res ?? {}) as Record<string, unknown>;
  const row = (r.proposal && typeof r.proposal === "object" ? r.proposal : r) as Record<string, unknown>;
  const landed = Array.isArray(row.landed) ? (row.landed as Array<Record<string, unknown>>) : [];
  const file = landed.find((l) => l.profileSlug === "file" || l.kind === "file");
  if (typeof file?.id === "string" && file.id) return file.id;
  throw new Error(`proposal ${proposalId} was approved, but the pod does not say which file it stored yet`);
}

/**
 * The library destination's steps. The library is read only when a clip is
 * uploaded (an empty outbox reads nothing), once per pass; a read that fails
 * fails that clip's step (retried), and the next clip reads it again.
 */
export function libraryDeliverer(io: {
  door: LibraryDoor;
  readLibrary: () => Promise<unknown>;
  upload: (req: UploadRequest, remember: (p: PendingUpload) => void) => Promise<UploadOutcome>;
  resume: (pending: PendingUpload) => Promise<UploadOutcome | null>;
  readProposal: (proposalId: string) => Promise<unknown>;
  nonce?: () => string;
}): Deliverer {
  let space: Promise<string | null> | null = null;
  const libraryWorkspace = () => {
    if (!space) {
      const read = io.readLibrary().then(libraryWorkspaceOf);
      space = read;
      // A failed read is not kept (the next clip asks again); THIS clip's step still fails with it.
      read.then(
        () => undefined,
        () => {
          if (space === read) space = null;
        }
      );
    }
    return space;
  };
  const meta = (clip: { sidecar: unknown }, sha256: string) => ({ ...(clip.sidecar as object), sha256 });
  const nonce = io.nonce ?? (() => randomBytes(4).toString("hex"));
  return {
    upload: async (clip, _sha, hooks) => {
      // An upload whose store reply was lost is found again first (it needs no space read).
      if (hooks.pending) {
        const again = await io.resume(hooks.pending);
        if (again) return again;
      }
      const workspaceId = await libraryWorkspace();
      if (!workspaceId) {
        return {
          kind: "held",
          reason: "the library is in no space (no workspaceId or homeWorkspaceId): the clip's pod file needs one. File the library for a space in Synap; the clip waits on this Mac",
        };
      }
      return io.upload(
        // A unique title: how a store reply lost on the way is found again (`findStoredFile`).
        { file: clip.video, filename: `${clip.name}.mp4`, mimeType: "video/mp4", title: `Screen recording ${clip.name} · relay ${nonce()}`, workspaceId },
        hooks.remember
      );
    },
    uploadApproved: async (proposalId) => landedFileOf(await io.readProposal(proposalId), proposalId),
    // A retried call (a network cut after the pod filed it) resolves to the same run: one key per pod file and round.
    add: (clip, sha, round, fileId) => {
      if (!fileId) throw new Error("no pod file to add: the clip is uploaded again");
      return io.door.add(fileId, meta(clip, sha), `synap-record:${sha}:${fileId}:add:${round}`);
    },
    poll: (hostJobId) => io.door.status(hostJobId),
    // The approved run IS the add: its row, or its host job, polled like any other. Never a new upload or add.
    afterApproval: async (_clip, _sha, proposalId) => classifyAddAnswer(approvedRunOf(await io.readProposal(proposalId), proposalId)),
  };
}

export async function buildSendDeps(
  settings: RecorderSettings,
  paths: RecorderPaths,
  config: Pick<RecorderConfig, "source" | "noLibrary"> = { source: "legacy" }
): Promise<SendDeps> {
  const gaps = destinationGaps(settings, config.source, config.noLibrary);
  if (gaps.length) throw new Error(`${gaps.join("; ")}: the clips wait in the outbox`);
  const { cfg } = await resolveRecorderKey(settings);
  const dest = settings.destination;
  let deliverer: Deliverer;
  let destination: string;
  if (dest.kind === "library") {
    const libraryId = dest.libraryId;
    const mcp = podMcp(cfg);
    deliverer = libraryDeliverer({
      door: libraryDoor(mcp, libraryId),
      readLibrary: () => getEntityVia(mcp, libraryId),
      upload: (req, remember) => uploadClip(mcp, req, fetch, remember),
      resume: (pending) => resumeUpload(mcp, pending),
      readProposal: (proposalId) => hubGet(`/proposals/${encodeURIComponent(proposalId)}`, {}, cfg),
    });
    destination = `library:${libraryId}`;
  } else {
    const workspaceId = dest.workspaceId;
    deliverer = {
      add: (clip) => uploadRecording(cfg, workspaceId, clip.video, clip.sidecar),
      poll: async () => {
        throw new Error("a pod upload has no host job to wait for");
      },
      afterApproval: (clip, _sha, proposalId) => afterRecordingApproval(cfg, workspaceId, clip.sidecar, proposalId),
    };
    destination = `pod:${workspaceId}`;
  }
  return {
    now: () => new Date(),
    sha256: sha256File,
    deliverer,
    proposalOutcome: async (id) => classifyProposalStatus(statusOf(await hubGet(`/proposals/${encodeURIComponent(id)}`, {}, cfg))),
    keepLocalDays: settings.keepLocalDays,
    sentDir: paths.sent,
    ledgerFile: paths.ledger,
    destination,
  };
}

/**
 * The clip folders, created when missing. A capability install's storage
 * folder itself is never created here: missing means its disk is unplugged
 * (the runner made it at install), and the clips wait on that disk.
 */
export function ensureClipDirs(config: RecorderConfig): void {
  if (config.source === "tool" && config.storage && !fs.existsSync(config.storage)) {
    throw new Error(`the storage folder ${config.storage} is not there (is its disk connected?): nothing sent`);
  }
  ensureRecorderDirs(config.paths);
}

export async function recordSend(opts: Common & { retry?: boolean; quiet?: boolean }): Promise<void> {
  const stamp = () => new Date().toISOString();
  let release: (() => void) | null = null;
  try {
    const config = recorderConfig();
    const { paths, settings } = config;
    ensureClipDirs(config);
    const now = new Date();
    // Buffer mode keeps the last N minutes; back in mode `all`, nothing stays buffered.
    const window = settings.mode === "buffer" ? settings.bufferMinutes : 0;
    const pruned = pruneBuffer(paths.buffer, window, now);
    if (pruned.length && !opts.quiet) log.dim(`Buffer: deleted ${pruned.length} clip(s) older than ${window} min.`);
    pruneSent(paths.sent, settings.keepLocalDays, now);
    const expired = expireUnsent(paths.outbox, settings.expireUnsentDays, now);
    if (expired.length) {
      log.warn(`Deleted ${expired.length} clip(s) refused or never approved within ${settings.expireUnsentDays} days: ${expired.join(", ")}`);
    }
    if (listClips(paths.outbox).clips.length === 0 && !opts.retry) {
      writeSenderStatus(paths, { ok: true });
      if (!opts.quiet) log.info("Nothing to send.");
      if (opts.json) console.log("[]");
      return;
    }
    release = takeLock(path.join(paths.root, "send.lock"));
    if (!release) {
      if (!opts.quiet) log.info("Another send is running.");
      return;
    }
    const deps = await buildSendDeps(settings, paths, config);
    const results = await sendPass(paths.outbox, deps, { retryRefused: opts.retry });
    if (opts.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) printResult(r, opts.quiet ? stamp() : undefined);
    }
    // A clip the system holds (too big, a library in no space, a tool to update) is said where the app reads it
    // (sender.json → the recorder's state and menu) and in `synap record status`.
    const held = results.filter((r): r is Extract<SendResult, { result: "held" }> => r.result === "held");
    writeSenderStatus(paths, held.length ? { problem: `${held.length} clip(s) kept on this Mac and waiting: ${held[0]!.reason}` } : { ok: true });
    if (results.some((r) => r.result === "retry")) process.exitCode = 2;
  } catch (e) {
    try {
      writeSenderStatus(recorderPaths(), { problem: (e as Error).message ?? String(e) });
      // empty-ok: the status file is a courtesy; the failure itself is said just below and exits non-zero.
    } catch {}
    if (opts.quiet) console.error(`${stamp()} ${(e as Error).message}`);
    fail(e);
  } finally {
    release?.();
  }
}

function printResult(r: SendResult, stamp?: string): void {
  // In the launchd log only what changed is written (a clip still waiting is not news).
  if (stamp && (r.result === "waiting" || r.result === "proposed")) return;
  const p = stamp ? `${stamp} ` : "";
  switch (r.result) {
    case "sent":
      log.success(`${p}${r.name}: sent`);
      break;
    case "running":
      log.info(`${p}${r.name}: the library is indexing it (job ${r.hostJobId})`);
      break;
    case "proposed":
      log.info(`${p}${r.name}: waits for your approval${r.reviewUrl ? `: ${r.reviewUrl}` : ` (proposal ${r.proposalId})`}`);
      break;
    case "waiting":
      log.dim(`${p}${r.name}: next try at ${r.until}${r.lastError ? ` (${r.lastError})` : ""}`);
      break;
    case "retry":
      log.warn(`${p}${r.name}: ${r.error} (kept; next try at ${r.nextAttemptAt})`);
      break;
    case "refused":
      log.warn(`${p}${r.name}: refused: ${r.reason} (kept; retry: synap record send --retry)`);
      break;
    case "held":
      log.warn(`${p}${r.name}: waits: ${r.reason} (kept, never expired; next try at ${r.until})`);
      break;
    case "skipped":
      log.warn(`${p}${r.name}: skipped: ${r.reason}`);
      break;
  }
}

// ─── keep (buffer mode) ───────────────────────────────────────────────────────

export async function recordKeep(minutesArg: string, opts: Common): Promise<void> {
  try {
    const minutes = Number(minutesArg);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`minutes must be a positive number, got "${minutesArg}"`);
    const { settings, paths } = recorderConfig();
    if (settings.mode !== "buffer") {
      throw new Error("The recorder is in mode `all`: every clip is sent already. Buffer mode: synap record config set mode buffer");
    }
    // Close the clip being recorded so its last minutes are kept too.
    const state = readState(paths);
    if (state?.clip && (await isRecorderProcess(state.pid))) {
      process.kill(state.pid!, "SIGUSR1");
      const sidecar = path.join(paths.buffer, `${state.clip}.json`);
      const deadline = Date.now() + 20_000;
      while (!fs.existsSync(sidecar) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
      if (!fs.existsSync(sidecar)) log.warn(`The clip being recorded (${state.clip}) was not finished within 20 s: it is not kept.`);
    }
    const kept = moveToOutbox(selectForKeep(listClips(paths.buffer).clips, minutes, new Date()), paths.outbox);
    if (kept.length === 0) {
      log.info(`No clip in the last ${minutes} min.`);
      return;
    }
    log.success(`Kept ${kept.length} clip(s) from the last ${minutes} min.`);
    await recordSend({ json: opts.json });
  } catch (e) {
    fail(e);
  }
}

// ─── promote ──────────────────────────────────────────────────────────────────

interface LedgerLine {
  name: string;
  sha256: string;
  row?: Record<string, unknown>;
  sidecar?: Record<string, unknown>;
}

/** The library path of a sent clip, from the row the door answered (`location.path`, maybe `host:/path`). */
export function libraryPathOf(row: Record<string, unknown> | undefined): string | null {
  const loc = row?.location as Record<string, unknown> | undefined;
  const raw = typeof loc?.path === "string" ? loc.path : null;
  if (!raw) return null;
  return raw.replace(/^[A-Za-z0-9._@-]+:(?=\/)/, "");
}

export function findLedgerLine(ledgerFile: string, ref: string): LedgerLine | null {
  if (!fs.existsSync(ledgerFile)) return null;
  const lines = fs
    .readFileSync(ledgerFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as LedgerLine);
  const hits = lines.filter((l) => l.name === ref || (ref.length >= 8 && l.sha256.startsWith(ref)));
  if (hits.length > 1 && new Set(hits.map((h) => h.sha256)).size > 1) {
    throw new Error(`"${ref}" names ${hits.length} clips: give more of the sha256`);
  }
  return hits.at(-1) ?? null;
}

export async function recordPromote(ref: string, opts: Common & { workspace?: string; path?: string; sha?: string }): Promise<void> {
  let work = "";
  try {
    const config = recorderConfig();
    const { paths } = config;
    let settings = config.settings;
    if (config.source === "tool") {
      const { cfg } = await resolveRecorderKey(settings);
      const mcp = podMcp(cfg);
      settings = await withLibraryLocation(settings, (id) => getEntityVia(mcp, id));
      pinLibraryLocation(libraryPinFile(paths), settings);
    }
    const dest = settings.destination;
    if (dest.kind !== "library") throw new Error("promote reads a clip from the screen library; the destination is the pod already.");
    if (!dest.sshHost || !dest.path) throw new Error("No library host or path is set: synap record config set destination.sshHost <host>");
    const workspaceId = opts.workspace ?? settings.promoteWorkspaceId;
    if (!workspaceId) throw new Error("Which space? --workspace <id>, or: synap record config set promoteWorkspaceId <id> --local");
    const line = findLedgerLine(paths.ledger, ref);
    const remoteFile = opts.path ?? libraryPathOf(line?.row);
    const sha = opts.sha ?? line?.sha256;
    if (!remoteFile || !sha) {
      throw new Error(`No sent clip "${ref}" on this Mac: pass the library path and its sha256 (--path /srv/screens/clips/... --sha <sha256>)`);
    }
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error(`not a sha256: ${sha}`);
    work = fs.mkdtempSync(path.join(os.tmpdir(), "synap-promote-"));
    const local = path.join(work, `${line?.name ?? sha.slice(0, 16)}.mp4`);
    await rsyncFrom(dest.sshHost, remoteFile, local);
    const got = await sha256File(local);
    if (got !== sha) throw new Error(`the library's copy does not match its sha256 (${got} ≠ ${sha}): nothing uploaded`);
    const sidecar = (line?.sidecar ?? {
      name: line?.name ?? sha.slice(0, 16),
      app: "Screen",
      bundleId: "",
      windowTitle: "",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 0,
      device: os.hostname(),
      width: 0,
      height: 0,
      fps: 0,
      codec: "",
      bytes: fs.statSync(local).size,
    }) as unknown as Parameters<typeof uploadRecording>[3];
    // A person's act: the CLI's own key (a proposal when it is an agent's).
    const cfg = await resolveHubConfig();
    const outcome = await uploadRecording(cfg, workspaceId, local, sidecar);
    if (outcome.kind === "proposed") {
      log.info(`Proposed for your review${outcome.reviewUrl ? `: ${outcome.reviewUrl}` : ` (proposal ${outcome.proposalId})`}`);
      log.dim("Once it is approved, run promote again to mark the clip promoted in the library.");
      if (opts.json) console.log(JSON.stringify(outcome, null, 2));
      return;
    }
    if (outcome.kind !== "added") throw new Error(`the pod did not keep it: ${JSON.stringify(outcome)}`);
    const screenlib = `${dest.path.replace(/\/$/, "")}/bin/screenlib`;
    await sshRun(dest.sshHost, [screenlib, "mark", sha, "promoted"]);
    if (opts.json) {
      console.log(JSON.stringify({ ...outcome.row, sha256: sha, promoted: true }, null, 2));
      return;
    }
    log.success(`Promoted ${line?.name ?? sha.slice(0, 12)}: recording ${String(outcome.row.assetId)} (file ${String(outcome.row.fileEntityId)})`);
    log.dim("Marked promoted in the screen library: prune keeps it.");
  } catch (e) {
    fail(e);
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}
