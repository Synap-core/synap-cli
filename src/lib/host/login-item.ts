/**
 * A tool's LOGIN ITEM on this computer (founder decision 8023c577; contract
 * backend#1592, `loginItemSchema`'s doc comment): ONE user-level program
 * started at sign-in, a macOS LaunchAgent or a systemd user unit, named
 * `live.synap.tool.<capabilityKey>` (never declared by the manifest).
 *
 *   macOS   ~/Library/LaunchAgents/<name>.plist, `ProgramArguments` an ARRAY
 *           of XML-escaped `<string>` items (never `/bin/sh -c`), `KeepAlive`
 *           per `restart`, loaded with `launchctl bootstrap gui/<uid>`.
 *   Linux   ~/.config/systemd/user/<name>.service, `ExecStart=` each item
 *           double-quoted (`\` and `"` escaped, `%` written `%%`, `$` written
 *           `$$`), `Restart=` per `restart`, `systemctl --user enable --now`.
 *
 * Synap writes a MARKER in every file it writes (the plist keys
 * `SynapManaged` = true and `SynapCapability` = <capabilityKey>; the unit
 * line `# synap-managed: <capabilityKey>`) and replaces or removes only a file
 * that carries it for THIS capability: a file at that path that Synap did not
 * write is never touched, and the job says so.
 *
 * A login item the PERSON turned off (macOS Login Items: `launchctl
 * print-disabled` lists it disabled; Linux: `systemctl --user is-enabled` says
 * disabled for a unit Synap wrote) is respected: never re-enabled by a verify
 * or an update; it reads as the tool `paused` (lead's default, wave 9691b3ee,
 * overridable by the founder).
 *
 * Never root, never sudo, never a system-wide location: `/bin/launchctl` in
 * the person's `gui/<uid>` domain, `systemctl --user` (by absolute path). Every
 * command goes through the runner's exec seam (`RunContext.run`) with a time
 * limit, so tests see each argv.
 */

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-file.js";
import type { ProcessResult } from "./tool.js";
import {
  fillComputerText,
  loginItemName,
  SETTING_CONTROL_CHARS,
  type ComputerFillContext,
  type LoginItemRestart,
  type OsLoginItem,
} from "./tool-settings.js";
import type { FinishStep } from "./wire.js";

export type LoginItemOs = "darwin" | "linux";

/** Where a capability's login item lives on this computer. */
export interface LoginItemTarget {
  capabilityKey: string;
  name: string;
  os: LoginItemOs;
  /** The plist or unit file. */
  file: string;
}

/** The login item to write: the target, the filled argv, how it restarts. */
export interface LoginItemPlan extends LoginItemTarget {
  /** The pinned program, then each filled arg: ONE argv item each. */
  argv: string[];
  restart: LoginItemRestart;
  /** macOS: where launchd writes the program's output. */
  logFile?: string;
}

export function loginItemTarget(capabilityKey: string, os: string, home: string): LoginItemTarget | { error: string } {
  if (os !== "darwin" && os !== "linux") return { error: `a login item is not written on ${os}` };
  const name = loginItemName(capabilityKey);
  if (!name) return { error: `${capabilityKey} cannot name a login item (live.synap.tool.<capabilityKey> is not a valid label)` };
  const file =
    os === "darwin" ? path.join(home, "Library", "LaunchAgents", `${name}.plist`) : path.join(home, ".config", "systemd", "user", `${name}.service`);
  return { capabilityKey, name, os, file };
}

/**
 * The login item as this computer runs it: the pinned bin of
 * `install.<os>.bins[program]` and each arg, filled by `fillComputerText`
 * (one pass; `{workdir}` and `{fixture}` are not given, so they are refused).
 * Every FINAL argv item is checked again for a control character: a literal
 * arg, the bin path and each filled value alike.
 */
export function planLoginItem(p: {
  target: LoginItemTarget;
  item: OsLoginItem;
  /** `install.<os>.bins` as declared (`{placeholder}` paths). */
  bins: Record<string, string> | undefined;
  fill: ComputerFillContext;
  logFile?: string;
}): LoginItemPlan {
  const raw = p.bins?.[p.item.program];
  if (!raw) throw new Error(`the login item's program ${p.item.program} is not one of install.${p.target.os}.bins: it runs only pinned`);
  // A login item outlives the job: the placeholders of one job are never given.
  const { workdir: _w, fixture: _f, ...lasting } = p.fill.placeholders;
  const fill: ComputerFillContext = { ...p.fill, placeholders: lasting };
  const program = fillComputerText(raw, { placeholders: lasting });
  if (!path.isAbsolute(program)) throw new Error(`the login item's program ${p.item.program} is not an absolute path (${program})`);
  const argv = [program, ...(p.item.args ?? []).map((a) => fillComputerText(a, fill))];
  argv.forEach((a, i) => {
    if (SETTING_CONTROL_CHARS.test(a)) throw new Error(`the login item's argument ${i} holds a control character: refused`);
  });
  if (p.logFile && SETTING_CONTROL_CHARS.test(p.logFile)) throw new Error("the login item's log file holds a control character: refused");
  return { ...p.target, argv, restart: p.item.restart ?? "on-failure", ...(p.logFile ? { logFile: p.logFile } : {}) };
}

// ── The files ─────────────────────────────────────────────────────────────────

/** XML text: the five characters that mean something in XML, escaped. */
export function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** The LaunchAgent plist. Golden-tested: change it only with its test. */
export function renderPlist(plan: LoginItemPlan): string {
  const keepAlive =
    plan.restart === "always" ? "  <true/>" : plan.restart === "never" ? "  <false/>" : "  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>";
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(plan.name)}</string>`,
    "  <key>SynapManaged</key>",
    "  <true/>",
    "  <key>SynapCapability</key>",
    `  <string>${xmlEscape(plan.capabilityKey)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...plan.argv.map((a) => `    <string>${xmlEscape(a)}</string>`),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    keepAlive,
    ...(plan.logFile
      ? ["  <key>StandardOutPath</key>", `  <string>${xmlEscape(plan.logFile)}</string>`, "  <key>StandardErrorPath</key>", `  <string>${xmlEscape(plan.logFile)}</string>`]
      : []),
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

/** One `ExecStart=` item: double-quoted, `\` and `"` escaped, `%` → `%%`, `$` → `$$`. */
export function systemdQuote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

const SYSTEMD_RESTART: Record<LoginItemRestart, string> = { never: "no", "on-failure": "on-failure", always: "always" };

/** The systemd user unit. Golden-tested: change it only with its test. */
export function renderUnit(plan: LoginItemPlan): string {
  return [
    `# synap-managed: ${plan.capabilityKey}`,
    "# Written by Synap (synap worker): replaced or removed only by Synap.",
    "[Unit]",
    `Description=Synap tool ${plan.capabilityKey}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${plan.argv.map(systemdQuote).join(" ")}`,
    `Restart=${SYSTEMD_RESTART[plan.restart]}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** Does this file's text carry Synap's marker for THIS capability? */
export function carriesMarker(text: string, target: LoginItemTarget): boolean {
  if (target.os === "darwin") {
    const key = xmlEscape(target.capabilityKey).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return /<key>SynapManaged<\/key>\s*<true\/>/.test(text) && new RegExp(`<key>SynapCapability</key>\\s*<string>${key}</string>`).test(text);
  }
  return text.split("\n").some((l) => l.trim() === `# synap-managed: ${target.capabilityKey}`);
}

/** A file at the login item's path that Synap did not write: never replaced, never removed. */
export class NotSynapsFileError extends Error {
  constructor(readonly file: string) {
    super(`${file} exists and was not written by Synap (it has no Synap marker for this tool): it was left as it is. Move it away, then try again`);
    this.name = "NotSynapsFileError";
  }
}

/**
 * Whether the login item file exists, and Synap may replace or remove it.
 * Throws {@link NotSynapsFileError} for a file without the marker, or a link.
 */
export function ownedFile(target: LoginItemTarget): { exists: boolean } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target.file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    throw err;
  }
  if (!st.isFile()) throw new NotSynapsFileError(target.file);
  if (!carriesMarker(fs.readFileSync(target.file, "utf8"), target)) throw new NotSynapsFileError(target.file);
  return { exists: true };
}

// ── Loading it ────────────────────────────────────────────────────────────────

export const LAUNCHCTL = "/bin/launchctl";
/** Where systemctl lives on the systems a login item is written for. */
const SYSTEMCTL_PATHS = ["/usr/bin/systemctl", "/bin/systemctl", "/usr/local/bin/systemctl"];
let systemctlFound: string | null | undefined;
/** systemctl by absolute path, looked up once; null when this computer has none. */
export function systemctlPath(): string | null {
  if (systemctlFound === undefined) systemctlFound = SYSTEMCTL_PATHS.find((p) => fs.existsSync(p)) ?? null;
  return systemctlFound;
}

/** Each launchctl / systemctl call ends within this. */
export const LOGIN_ITEM_CALL_TIMEOUT_MS = 30_000;
/** How long an update or a remove waits for launchd to let the old program go (launchd's own ExitTimeOut is 20 s). */
export const BOOTOUT_WAIT_MS = 25_000;
const BOOTOUT_POLL_MS = 250;

export interface LoginItemDeps {
  /** The runner's exec seam: one argv, never a shell line. */
  run: (argv: string[], opts?: { timeoutMs?: number }) => Promise<ProcessResult>;
  /** The person's uid (the `gui/<uid>` launchd domain). */
  uid: number;
  /** systemctl's absolute path (default: {@link systemctlPath}). */
  systemctl?: string;
  sleep?: (ms: number) => Promise<void>;
}

const NO_BUS = /Failed to connect to bus|\$DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR/i;
/** launchd: the service is not loaded (exit 113, or 3 "No such process"). */
const NOT_LOADED = /Could not find service|No such process|not find/i;
/** systemd: the unit is not there or not loaded. */
const NO_UNIT = /not loaded|does not exist|No such file|not found/i;

function failed(argv: string[], r: ProcessResult): string {
  const out = `${r.stderr}\n${r.stdout}`.trim().split("\n").slice(-3).join(" ").slice(0, 400);
  const why = r.error ?? `exit ${r.exitCode}${out ? `: ${out}` : ""}`;
  const hint =
    path.basename(argv[0] ?? "") === "systemctl" && NO_BUS.test(`${r.stderr}${r.stdout}`)
      ? " (no user session bus: the runner must run inside the person's login session, or with lingering on: `loginctl enable-linger $USER`)"
      : "";
  return `${argv.join(" ")} failed: ${why}${hint}`;
}

const call = (deps: LoginItemDeps, argv: string[]) => deps.run(argv, { timeoutMs: LOGIN_ITEM_CALL_TIMEOUT_MS });

async function must(deps: LoginItemDeps, argv: string[], tolerate?: RegExp): Promise<ProcessResult> {
  const r = await call(deps, argv);
  if (r.error || r.exitCode !== 0) {
    if (!r.error && tolerate?.test(`${r.stderr}\n${r.stdout}`)) return r;
    throw new Error(failed(argv, r));
  }
  return r;
}

function systemctl(deps: LoginItemDeps): string {
  const p = deps.systemctl ?? systemctlPath();
  if (!p) throw new Error("systemctl is not on this computer (looked in /usr/bin, /bin, /usr/local/bin): a login item needs systemd");
  return p;
}

const domain = (deps: LoginItemDeps) => `gui/${deps.uid}`;
const unitName = (t: LoginItemTarget) => `${t.name}.service`;

/** Did the PERSON turn this login item off (macOS Login Items, `systemctl --user disable`)? */
export async function loginItemDisabled(target: LoginItemTarget, deps: LoginItemDeps): Promise<boolean> {
  if (target.os === "darwin") {
    const argv = [LAUNCHCTL, "print-disabled", domain(deps)];
    const r = await call(deps, argv);
    if (r.error || r.exitCode !== 0) throw new Error(failed(argv, r));
    const esc = target.name.replace(/\./g, "\\.");
    return new RegExp(`"${esc}"\\s*=>\\s*(disabled|true)\\b`).test(r.stdout);
  }
  const argv = [systemctl(deps), "--user", "is-enabled", unitName(target)];
  const r = await call(deps, argv);
  if (r.error || NO_BUS.test(`${r.stderr}${r.stdout}`)) throw new Error(failed(argv, r));
  return r.stdout.trim() === "disabled";
}

/** Is the login item loaded (launchd: bootstrapped in `gui/<uid>`; systemd: enabled)? */
export async function loginItemLoaded(target: LoginItemTarget, deps: LoginItemDeps): Promise<{ loaded: boolean; detail: string }> {
  if (target.os === "darwin") {
    const argv = [LAUNCHCTL, "print", `${domain(deps)}/${target.name}`];
    const r = await call(deps, argv);
    if (r.error) throw new Error(failed(argv, r));
    if (r.exitCode === 0) {
      const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim();
      return { loaded: true, detail: `loaded in ${domain(deps)}${state ? ` (${state})` : ""}` };
    }
    return { loaded: false, detail: `not loaded in ${domain(deps)}` };
  }
  const sc = systemctl(deps);
  const argv = [sc, "--user", "is-enabled", unitName(target)];
  const r = await call(deps, argv);
  if (r.error || NO_BUS.test(`${r.stderr}${r.stdout}`)) throw new Error(failed(argv, r));
  const enabled = r.exitCode === 0 && r.stdout.trim() === "enabled";
  const active = await call(deps, [sc, "--user", "is-active", unitName(target)]);
  const state = active.stdout.trim() || "unknown";
  return { loaded: enabled, detail: `${enabled ? "enabled" : `not enabled (${r.stdout.trim() || `exit ${r.exitCode}`})`}, ${state}` };
}

/**
 * launchd: boot the label out and wait until it is gone (bootout returns
 * before the program has exited; launchd gives it up to its ExitTimeOut).
 * A label that is not loaded, or whose program exits between our look and the
 * bootout, is already where we want it: not an error.
 */
async function bootoutAndWait(target: LoginItemTarget, deps: LoginItemDeps): Promise<boolean> {
  const r = await must(deps, [LAUNCHCTL, "bootout", `${domain(deps)}/${target.name}`], NOT_LOADED);
  if (r.exitCode !== 0) return false;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  for (let waited = 0; waited < BOOTOUT_WAIT_MS; waited += BOOTOUT_POLL_MS) {
    if (!(await loginItemLoaded(target, deps)).loaded) return true;
    await sleep(BOOTOUT_POLL_MS);
  }
  if (!(await loginItemLoaded(target, deps)).loaded) return true;
  throw new Error(`${target.name} was still loaded ${BOOTOUT_WAIT_MS / 1000} s after launchctl bootout: its program did not exit`);
}

export interface LoginItemApplied {
  step: FinishStep;
  /** The person turned it off: the file was written, it was not started. */
  disabled: boolean;
  /** When the old program was gone and the new one about to start (Date.now()): a state written before is not the new program's. */
  startedAt: number;
}

/**
 * Write the login item and (re)load it. A file there that Synap did not
 * write is refused before anything changes. An existing item is reloaded
 * (launchd: bootout, wait, bootstrap; systemd: daemon-reload, restart). One
 * the person turned off is written but never started or enabled again.
 */
export async function installLoginItem(plan: LoginItemPlan, deps: LoginItemDeps): Promise<LoginItemApplied> {
  const t0 = Date.now();
  const had = ownedFile(plan);
  const text = plan.os === "darwin" ? renderPlist(plan) : renderUnit(plan);
  const disabled = had.exists || plan.os === "darwin" ? await loginItemDisabled(plan, deps) : false;
  fs.mkdirSync(path.dirname(plan.file), { recursive: true, mode: 0o700 });
  if (plan.logFile) fs.mkdirSync(path.dirname(plan.logFile), { recursive: true, mode: 0o700 });
  if (plan.os === "darwin") {
    const loaded = (await loginItemLoaded(plan, deps)).loaded;
    if (loaded) await bootoutAndWait(plan, deps);
    writeFileAtomic(plan.file, text, { mode: 0o644 });
    const startedAt = Date.now();
    if (disabled) return { step: { name: `login item ${plan.name}: written, not started (turned off by you)`, ok: true, durationMs: Date.now() - t0 }, disabled, startedAt };
    await must(deps, [LAUNCHCTL, "bootstrap", domain(deps), plan.file]);
    return { step: { name: `login item ${plan.name}: ${loaded ? "reloaded" : "loaded"}`, ok: true, durationMs: Date.now() - t0 }, disabled, startedAt };
  }
  const sc = systemctl(deps);
  writeFileAtomic(plan.file, text, { mode: 0o644 });
  await must(deps, [sc, "--user", "daemon-reload"]);
  const startedAt = Date.now();
  if (disabled) return { step: { name: `login item ${plan.name}: written, not started (turned off by you)`, ok: true, durationMs: Date.now() - t0 }, disabled, startedAt };
  if (had.exists) {
    await must(deps, [sc, "--user", "enable", unitName(plan)]);
    await must(deps, [sc, "--user", "restart", unitName(plan)]);
  } else {
    await must(deps, [sc, "--user", "enable", "--now", unitName(plan)]);
  }
  return { step: { name: `login item ${plan.name}: ${had.exists ? "reloaded" : "enabled and started"}`, ok: true, durationMs: Date.now() - t0 }, disabled, startedAt };
}

/**
 * Stop the login item and remove its file. The label is booted out (macOS)
 * or the unit stopped (Linux) even when the file is already gone: a program
 * still loaded from a deleted file is still running. Nothing there is not an
 * error. A file Synap did not write is refused ({@link NotSynapsFileError}).
 */
export async function removeLoginItem(target: LoginItemTarget, deps: LoginItemDeps): Promise<FinishStep> {
  const t0 = Date.now();
  const had = ownedFile(target);
  if (target.os === "darwin") {
    const was = await bootoutAndWait(target, deps);
    if (had.exists) fs.rmSync(target.file, { force: true });
    return { name: `login item ${target.name}: ${was ? "stopped" : "not loaded"}${had.exists ? ", removed" : ""}`, ok: true, durationMs: Date.now() - t0 };
  }
  const sc = systemctl(deps);
  if (had.exists) {
    await must(deps, [sc, "--user", "disable", "--now", unitName(target)], NO_UNIT);
    fs.rmSync(target.file, { force: true });
  } else {
    await must(deps, [sc, "--user", "stop", unitName(target)], NO_UNIT);
  }
  await must(deps, [sc, "--user", "daemon-reload"]);
  return { name: `login item ${target.name}: stopped${had.exists ? ", removed" : ""}`, ok: true, durationMs: Date.now() - t0 };
}
