/**
 * synap record — Synap Recorder, the menu-bar app that records the windows of
 * the apps you chose while one of them is in front, and its sender (plan
 * e9fd2134 L1, decision 28c98429).
 *
 *   synap record install            download the app, open it (grant Screen Recording)
 *   synap record start | stop       the app at login + the sender every minute (launchd)
 *   synap record status             what records, what waits to be sent, and why
 *   synap record apps add|remove|list
 *   synap record config [set <key> <value>]
 *   synap record keep <minutes>     buffer mode: send the last N minutes
 *   synap record send               one pass over the outbox
 *   synap record promote <clip>     a library clip → a pod recording (Content OS)
 *
 * The app writes `~/.synap/recorder/outbox/<name>.{mp4,json}`; `send` copies
 * each clip to `<sshHost>:<path>/_incoming/` (rsync over SSH), asks the pod's
 * `library.add` door to index it, and deletes the Mac's copy only once the
 * pod confirms the row (D7). See src/lib/recorder/*.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../utils/logger.js";
import { hubGet, renderHubError, resolveHubConfig } from "../lib/hub-client.js";
import { classifyProposalStatus, statusOf } from "./proposals-await.js";
import { getActivePodConfig } from "../lib/pod.js";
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
import { libraryDoor, podMcp } from "../lib/recorder/library-door.js";
import { resolveRecorderKey } from "../lib/recorder/key.js";
import { afterRecordingApproval, uploadRecording } from "../lib/recorder/recording-asset.js";
import {
  APP_LABEL,
  APP_NAME,
  SENDER_LABEL,
  agentLoaded,
  appAgentPlist,
  bootoutAgent,
  bootstrapAgent,
  download,
  findRecorderRelease,
  globalCliEntry,
  isRecorderProcess,
  launchAgentPath,
  plistCliEntry,
  rsyncFrom,
  rsyncTo,
  run,
  senderAgentPlist,
  sha256File,
  signatureRefusal,
  sshRun,
  verifyAppSignature,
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

function installedApp(paths: RecorderPaths): string | null {
  for (const dir of [paths.appDir, "/Applications"]) {
    const app = path.join(dir, APP_NAME);
    if (fs.existsSync(path.join(app, "Contents", "MacOS", "SynapRecorder"))) return app;
  }
  return null;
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
}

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

// ─── install ──────────────────────────────────────────────────────────────────

export interface InstallOpts {
  from?: string;
  /** The zip's sha256, required with --from (a release carries its own). */
  sha256?: string;
  /** The Apple Team ID a Developer ID build must be signed by (default: this CLI's RECORDER_TEAM_ID). */
  teamId?: string;
  /** Install an ad-hoc signed build (no Developer ID). */
  allowAdhoc?: boolean;
  open?: boolean;
  /** Record the suggested apps without asking. */
  defaultApps?: boolean;
}

/** Stop a recorder this CLI did not start through launchd (a verified pid only), and wait for it to finish its clip. */
async function stopLooseRecorder(paths: RecorderPaths): Promise<void> {
  const pid = readState(paths)?.pid;
  if (!(await isRecorderProcess(pid))) return;
  process.kill(pid!, "SIGTERM");
  const deadline = Date.now() + 15_000;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
  if (alive(pid)) throw new Error(`Synap Recorder (pid ${pid}) did not quit within 15 s: quit it from its menu, then try again.`);
}

/** The suggested apps, recorded only once the person says yes (or passes --default-apps). */
async function offerDefaultApps(paths: RecorderPaths, yes: boolean | undefined): Promise<void> {
  const settings = loadSettings(paths);
  if (settings.apps.length > 0) return;
  const list = DEFAULT_APPS.map(appLabel).join(", ");
  let ok = Boolean(yes);
  if (!ok && process.stdin.isTTY) {
    const prompts = (await import("prompts")).default;
    const answer = await prompts({ type: "confirm", name: "ok", message: `Record ${list}?`, initial: true });
    ok = answer.ok === true;
  }
  if (ok) {
    saveSettings({ ...settings, apps: DEFAULT_APPS }, paths);
    log.success(`Recording ${list}.`);
  } else {
    log.warn("No app is recorded yet: synap record apps defaults, or synap record apps add <app>");
  }
}

export async function recordInstall(opts: InstallOpts): Promise<void> {
  requireMac();
  const paths = recorderPaths();
  let work = "";
  try {
    ensureRecorderDirs(paths);
    const settings = ensureSettings(paths);
    if (!settings.podUrl) {
      const podUrl = getActivePodConfig()?.podUrl;
      if (podUrl) saveSettings({ ...settings, podUrl }, paths);
    }
    work = fs.mkdtempSync(path.join(os.tmpdir(), "synap-recorder-"));
    const zip = path.join(work, "SynapRecorder.zip");
    let from = "";
    let want = "";
    if (opts.from) {
      // Fail closed: a zip from anywhere else must come with its checksum.
      if (!opts.sha256 || !/^[a-f0-9]{64}$/i.test(opts.sha256)) {
        throw new Error("--from needs --sha256 <the zip's sha256> (the Recorder workflow prints it next to the zip)");
      }
      want = opts.sha256.toLowerCase();
      if (fs.existsSync(opts.from)) fs.copyFileSync(opts.from, zip);
      else await download(opts.from, zip);
      from = opts.from;
    } else {
      const release = await findRecorderRelease();
      if (!release) {
        throw new Error(
          "No Synap Recorder release yet. Download SynapRecorder.zip from the Recorder workflow's artifact " +
            "(github.com/Synap-core/synap-cli/actions/workflows/recorder.yml) and run: synap record install --from <zip> --sha256 <sha>"
        );
      }
      if (!release.shaUrl) throw new Error(`${release.tag} has no checksum file: nothing installed`);
      await download(release.zipUrl, zip);
      await download(release.shaUrl, `${zip}.sha256`);
      want = fs.readFileSync(`${zip}.sha256`, "utf8").trim().split(/\s+/)[0]!.toLowerCase();
      from = release.tag;
    }
    const got = await sha256File(zip);
    if (got !== want) throw new Error(`the download does not match its checksum (${got} ≠ ${want}): nothing installed`);
    await run("ditto", ["-x", "-k", zip, work]);
    const extracted = path.join(work, APP_NAME);
    if (!fs.existsSync(extracted)) throw new Error(`${from} holds no ${APP_NAME}`);
    const facts = await verifyAppSignature(extracted);
    const refusal = signatureRefusal(facts, { expectedTeamId: opts.teamId, allowAdhoc: opts.allowAdhoc });
    if (refusal) throw new Error(`${refusal}: nothing installed`);

    // Replace a running copy: stop it first so its clip is finished.
    const wasLoaded = await agentLoaded(APP_LABEL);
    if (wasLoaded) await bootoutAgent(APP_LABEL);
    await stopLooseRecorder(paths);

    fs.mkdirSync(paths.appDir, { recursive: true });
    const target = path.join(paths.appDir, APP_NAME);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(extracted, target);
    log.success(`Installed ${target} (${from}, ${facts.teamId ? `team ${facts.teamId}` : "ad-hoc"})`);
    await offerDefaultApps(paths, opts.defaultApps);

    if (wasLoaded) {
      await bootstrapAgent(APP_LABEL, launchAgentPath(APP_LABEL));
      log.dim("Restarted it at login.");
    } else if (opts.open !== false) {
      // One recorder at a time: the app holds a lock, and `start` stops this
      // copy before launchd runs its own.
      await run("open", [target]);
    }
    log.blank();
    log.info("First time only: macOS asks to let Synap Recorder record the screen.");
    log.dim("System Settings › Privacy & Security › Screen Recording: turn Synap Recorder on, then Quit & Reopen.");
    log.info("Then: synap record start   (records at login, sends every minute)");
  } catch (e) {
    fail(e);
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

// ─── start / stop ─────────────────────────────────────────────────────────────

export async function recordStart(): Promise<void> {
  requireMac();
  const paths = recorderPaths();
  try {
    ensureRecorderDirs(paths);
    const settings = ensureSettings(paths);
    const app = installedApp(paths);
    if (!app) throw new Error("Synap Recorder is not installed: run `synap record install` first.");
    const cliEntry = (await globalCliEntry()) ?? fs.realpathSync(process.argv[1] ?? "");
    const appPlist = launchAgentPath(APP_LABEL);
    const senderPlist = launchAgentPath(SENDER_LABEL);
    fs.mkdirSync(path.dirname(appPlist), { recursive: true });
    fs.writeFileSync(appPlist, appAgentPlist(app, path.join(paths.root, "app.log")));
    fs.writeFileSync(senderPlist, senderAgentPlist(process.execPath, cliEntry, path.join(paths.root, "sender.log")));
    // One recorder: a copy opened by `install` stops before launchd runs its own.
    if (!(await agentLoaded(APP_LABEL))) await stopLooseRecorder(paths);
    await bootstrapAgent(APP_LABEL, appPlist);
    await bootstrapAgent(SENDER_LABEL, senderPlist);
    log.success("Synap Recorder starts at login, and its clips are sent every minute.");
    log.dim(`Sender: ${cliEntry}`);
    if (settings.apps.length === 0) {
      log.warn("No app is recorded yet: synap record apps defaults, or synap record apps add <app>");
    } else {
      log.dim(`Recording: ${settings.apps.map(appLabel).join(", ")} (mode ${settings.mode})`);
    }
    for (const missing of destinationGaps(settings)) log.warn(`${missing}: clips wait in the outbox until it is set.`);
  } catch (e) {
    fail(e);
  }
}

/** What the sender still needs before it can send (empty: ready). */
export function destinationGaps(settings: RecorderSettings): string[] {
  const gaps: string[] = [];
  if (!settings.podUrl) gaps.push("No pod (synap record config set podUrl <url>)");
  const d = settings.destination;
  if (d.kind === "library") {
    if (!d.libraryId) gaps.push("No library (synap record config set destination.libraryId <id>)");
    if (!d.sshHost) gaps.push("No library host (synap record config set destination.sshHost <host>)");
    if (!d.path) gaps.push("No library path (synap record config set destination.path </path/on/host>)");
  }
  return gaps;
}

export async function recordStop(opts: { all?: boolean }): Promise<void> {
  requireMac();
  try {
    const was = await bootoutAgent(APP_LABEL);
    log.success(was ? "Stopped Synap Recorder (its open clip is finished and sent)." : "Synap Recorder was not running.");
    if (opts.all) {
      await bootoutAgent(SENDER_LABEL);
      log.dim("The sender is stopped too: clips left in the outbox wait for `synap record send`.");
    } else {
      log.dim("The sender keeps sending what is in the outbox (stop it too: synap record stop --all).");
    }
  } catch (e) {
    fail(e);
  }
}

// ─── status ───────────────────────────────────────────────────────────────────

export async function recordStatus(opts: Common): Promise<void> {
  const paths = recorderPaths();
  try {
    const settings = loadSettings(paths);
    const state = readState(paths);
    const running = alive(state?.pid) && state?.running !== false;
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
    const agents = process.platform === "darwin"
      ? { app: await agentLoaded(APP_LABEL), sender: await agentLoaded(SENDER_LABEL) }
      : { app: false, sender: false };
    // The sender runs the CLI its plist names: gone, or not the global one any more, it is stale.
    const senderPlist = launchAgentPath(SENDER_LABEL);
    const senderCli = fs.existsSync(senderPlist) ? plistCliEntry(fs.readFileSync(senderPlist, "utf8")) : null;
    const globalCli = process.platform === "darwin" ? await globalCliEntry() : null;
    const senderStale = Boolean(senderCli && (!fs.existsSync(senderCli) || (globalCli && globalCli !== senderCli)));
    const expireBefore = Date.now() - settings.expireUnsentDays * 86_400_000;
    const expiring = waiting.filter((w) => w.state?.stage === "refused" || w.state?.stage === "proposed").map((w) => w.name);
    const unfinished = fs.existsSync(paths.unfinished) ? fs.readdirSync(paths.unfinished).length : 0;
    const report = {
      installed: installedApp(paths),
      running,
      state,
      agents,
      settingsFile: paths.settings,
      mode: settings.mode,
      apps: settings.apps,
      destination: settings.destination,
      key,
      outbox: waiting,
      skipped: outbox.skipped,
      buffered,
      sent,
      senderCli,
      senderStale,
      gaps: destinationGaps(settings),
      expiring,
      expireBefore: new Date(expireBefore).toISOString(),
      unfinished,
    };
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    log.heading("Synap Recorder");
    log.info(`App: ${report.installed ?? "not installed (synap record install)"}`);
    log.info(`Now: ${running ? `${state?.phase ?? "running"}${state?.app ? `, ${state.app}` : ""}` : "not running"}`);
    if (state?.permission === "missing") log.warn("Screen Recording is not allowed yet: System Settings › Privacy & Security › Screen Recording.");
    if (state?.lastError) log.warn(`Last problem: ${state.lastError}`);
    log.info(`At login: ${agents.app ? "yes" : "no"} · sender every minute: ${agents.sender ? "yes" : "no"}`);
    log.info(`Mode: ${settings.mode}${settings.mode === "buffer" ? ` (last ${settings.bufferMinutes} min, ${buffered} clip(s) kept)` : ""}`);
    log.info(`Apps: ${settings.apps.length ? settings.apps.map(appLabel).join(", ") : "none yet (synap record apps defaults)"}`);
    for (const gap of report.gaps) log.warn(gap);
    if (senderStale) log.warn(`The sender runs ${senderCli}, which is gone or not the global synap: run synap record start again.`);
    if (unfinished) log.warn(`${unfinished} unfinished file(s) from a crash kept in ${paths.unfinished} (not sent).`);
    if (expiring.length) {
      log.warn(`${expiring.length} clip(s) refused or waiting for approval are deleted ${settings.expireUnsentDays} days after they were recorded.`);
    }
    const dest = settings.destination;
    log.info(
      dest.kind === "library"
        ? `Destination: ${dest.sshHost}:${dest.path} (library ${dest.libraryId || "not set"})`
        : `Destination: the pod (space ${dest.workspaceId})`
    );
    log.info(`Key: ${key}`);
    log.info(`Sent: ${sent} · waiting: ${waiting.length}`);
    for (const w of waiting) {
      const s = w.state;
      const why = !s
        ? "not tried yet"
        : s.stage === "proposed"
          ? `waits for your approval (${s.reviewUrl ?? s.proposalId})`
          : s.stage === "refused"
            ? `refused: ${s.lastError} (retry: synap record send --retry)`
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
    const settings = loadSettings();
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

export function recordAppsDefaults(): void {
  try {
    let settings = loadSettings();
    for (const rule of DEFAULT_APPS) settings = addApp(settings, rule);
    saveSettings(settings);
    log.success(`Recording ${DEFAULT_APPS.map(appLabel).join(", ")}.`);
  } catch (e) {
    fail(e);
  }
}

export function recordAppsRemove(idOrName: string, opts: { window?: string }): void {
  try {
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
    const paths = recorderPaths();
    if (opts.path) {
      console.log(paths.settings);
      return;
    }
    const settings = ensureSettings(paths);
    console.log(JSON.stringify(settings, null, 2));
    if (!opts.json) log.dim(`${paths.settings} · change one: synap record config set <key> <value>`);
  } catch (e) {
    fail(e);
  }
}

export function recordConfigSet(key: string, value: string): void {
  try {
    const next = saveSettings(setSetting(ensureSettings(), key, value));
    const shown = key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], next);
    log.success(`${key} = ${JSON.stringify(shown)}`);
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

export async function buildSendDeps(settings: RecorderSettings, paths: RecorderPaths): Promise<SendDeps> {
  const gaps = destinationGaps(settings);
  if (gaps.length) throw new Error(`${gaps.join("; ")}: the clips wait in the outbox`);
  const { cfg } = await resolveRecorderKey(settings);
  const dest = settings.destination;
  let deliverer: Deliverer;
  let destination: string;
  let remote: SendDeps["remote"];
  if (dest.kind === "library") {
    const libraryId = dest.libraryId;
    const door = libraryDoor(podMcp(cfg), libraryId);
    const meta = (clip: { sidecar: unknown }, sha256: string) => ({ ...(clip.sidecar as object), sha256 });
    deliverer = {
      copiesFirst: true,
      add: (clip, sha, round) => door.add(`${clip.name}.mp4`, meta(clip, sha), `synap-record:${sha}:add:${round}`),
      poll: (hostJobId) => door.status(hostJobId),
      // The approved proposal ran the add; the sender copied the clip again:
      // adding the same bytes answers the row the library holds for them
      // (`added: true, already: true`). A key of its own: not the proposal again.
      afterApproval: (clip, sha, proposalId) => door.add(`${clip.name}.mp4`, meta(clip, sha), `synap-record:${sha}:after:${proposalId}`),
    };
    destination = `library:${libraryId}@${dest.sshHost}:${dest.path}`;
    remote = { host: dest.sshHost, incomingDir: `${dest.path.replace(/\/$/, "")}/_incoming` };
  } else {
    const workspaceId = dest.workspaceId;
    deliverer = {
      copiesFirst: false,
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
    copy: rsyncTo,
    deliverer,
    proposalOutcome: async (id) => classifyProposalStatus(statusOf(await hubGet(`/proposals/${encodeURIComponent(id)}`, {}, cfg))),
    ...(remote ? { remote } : {}),
    keepLocalDays: settings.keepLocalDays,
    sentDir: paths.sent,
    ledgerFile: paths.ledger,
    destination,
  };
}

export async function recordSend(opts: Common & { retry?: boolean; quiet?: boolean }): Promise<void> {
  const paths = recorderPaths();
  const stamp = () => new Date().toISOString();
  let release: (() => void) | null = null;
  try {
    const settings = loadSettings(paths);
    ensureRecorderDirs(paths);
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
      if (!opts.quiet) log.info("Nothing to send.");
      if (opts.json) console.log("[]");
      return;
    }
    release = takeLock(path.join(paths.root, "send.lock"));
    if (!release) {
      if (!opts.quiet) log.info("Another send is running.");
      return;
    }
    const deps = await buildSendDeps(settings, paths);
    const results = await sendPass(paths.outbox, deps, { retryRefused: opts.retry });
    if (opts.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) printResult(r, opts.quiet ? stamp() : undefined);
    }
    if (results.some((r) => r.result === "retry")) process.exitCode = 2;
  } catch (e) {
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
    case "skipped":
      log.warn(`${p}${r.name}: skipped: ${r.reason}`);
      break;
  }
}

// ─── keep (buffer mode) ───────────────────────────────────────────────────────

export async function recordKeep(minutesArg: string, opts: Common): Promise<void> {
  const paths = recorderPaths();
  try {
    const minutes = Number(minutesArg);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`minutes must be a positive number, got "${minutesArg}"`);
    const settings = loadSettings(paths);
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
  const paths = recorderPaths();
  let work = "";
  try {
    const settings = loadSettings(paths);
    const dest = settings.destination;
    if (dest.kind !== "library") throw new Error("promote reads a clip from the screen library; the destination is the pod already.");
    if (!dest.sshHost || !dest.path) throw new Error("No library host or path is set: synap record config set destination.sshHost <host>");
    const workspaceId = opts.workspace ?? settings.promoteWorkspaceId;
    if (!workspaceId) throw new Error("Which space? --workspace <id>, or: synap record config set promoteWorkspaceId <id>");
    const line = findLedgerLine(paths.ledger, ref);
    const remoteFile = opts.path ?? libraryPathOf(line?.row);
    const sha = opts.sha ?? line?.sha256;
    if (!remoteFile || !sha) {
      throw new Error(`No sent clip "${ref}" on this Mac: pass the library path and its sha256 (--path /data/screen-library/clips/... --sha <sha256>)`);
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
