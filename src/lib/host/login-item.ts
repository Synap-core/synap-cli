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
 * Synap writes a MARKER in every file it writes (the plist key
 * `SynapManaged` = true; the unit line `# synap-managed: <capabilityKey>`)
 * and replaces or removes only a file that carries it: a file at that path
 * that Synap did not write is never touched, and the job says so.
 *
 * Never root, never sudo, never a system-wide location: `launchctl` in the
 * person's `gui/<uid>` domain, `systemctl --user`. Every command goes through
 * the runner's exec seam (`RunContext.run`), so tests see each argv.
 */

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-file.js";
import type { ProcessResult } from "./tool.js";
import { fillComputerText, loginItemName, type ComputerFillContext, type LoginItemRestart, type OsLoginItem } from "./tool-settings.js";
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
  const args = (p.item.args ?? []).map((a) => fillComputerText(a, fill));
  return { ...p.target, argv: [program, ...args], restart: p.item.restart ?? "on-failure", ...(p.logFile ? { logFile: p.logFile } : {}) };
}

// ── The files ─────────────────────────────────────────────────────────────────

/** XML text: the five characters that mean something in XML, escaped. */
export function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

const PLIST_MARKER = /<key>SynapManaged<\/key>\s*<true\/>/;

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

/** Does this file's text carry Synap's marker for this capability? */
export function carriesMarker(text: string, target: LoginItemTarget): boolean {
  if (target.os === "darwin") return PLIST_MARKER.test(text);
  return text.split("\n").some((l) => l.trim() === `# synap-managed: ${target.capabilityKey}`);
}

/** A file at the login item's path that Synap did not write: never replaced, never removed. */
export class NotSynapsFileError extends Error {
  constructor(readonly file: string) {
    super(`${file} exists and was not written by Synap (it has no Synap marker): it was left as it is. Move it away, then try again`);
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

export interface LoginItemDeps {
  /** The runner's exec seam: one argv, never a shell line. */
  run: (argv: string[]) => Promise<ProcessResult>;
  /** The person's uid (the `gui/<uid>` launchd domain). */
  uid: number;
  sleep?: (ms: number) => Promise<void>;
}

const NO_BUS = /Failed to connect to bus|\$DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR/i;

function failed(argv: string[], r: ProcessResult): string {
  const out = `${r.stderr}\n${r.stdout}`.trim().split("\n").slice(-3).join(" ").slice(0, 400);
  const why = r.error ?? `exit ${r.exitCode}${out ? `: ${out}` : ""}`;
  const hint = argv[0] === "systemctl" && NO_BUS.test(`${r.stderr}${r.stdout}`)
    ? " (no user session bus: the runner must run inside the person's login session, or with lingering on: `loginctl enable-linger $USER`)"
    : "";
  return `${argv.join(" ")} failed: ${why}${hint}`;
}

async function must(deps: LoginItemDeps, argv: string[]): Promise<void> {
  const r = await deps.run(argv);
  if (r.error || r.exitCode !== 0) throw new Error(failed(argv, r));
}

const domain = (deps: LoginItemDeps) => `gui/${deps.uid}`;
const unitName = (t: LoginItemTarget) => `${t.name}.service`;

/** Is the login item loaded (launchd: bootstrapped in `gui/<uid>`; systemd: enabled)? */
export async function loginItemLoaded(target: LoginItemTarget, deps: LoginItemDeps): Promise<{ loaded: boolean; detail: string }> {
  if (target.os === "darwin") {
    const argv = ["launchctl", "print", `${domain(deps)}/${target.name}`];
    const r = await deps.run(argv);
    if (r.error) throw new Error(failed(argv, r));
    if (r.exitCode === 0) {
      const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim();
      return { loaded: true, detail: `loaded in ${domain(deps)}${state ? ` (${state})` : ""}` };
    }
    return { loaded: false, detail: `not loaded in ${domain(deps)}` };
  }
  const argv = ["systemctl", "--user", "is-enabled", unitName(target)];
  const r = await deps.run(argv);
  if (r.error) throw new Error(failed(argv, r));
  if (NO_BUS.test(`${r.stderr}${r.stdout}`)) throw new Error(failed(argv, r));
  const enabled = r.exitCode === 0 && r.stdout.trim() === "enabled";
  const active = await deps.run(["systemctl", "--user", "is-active", unitName(target)]);
  const state = active.stdout.trim() || "unknown";
  return { loaded: enabled, detail: `${enabled ? "enabled" : `not enabled (${r.stdout.trim() || `exit ${r.exitCode}`})`}, ${state}` };
}

/** launchd's bootout returns before the service is gone: wait for it (at most ~5 s). */
async function waitUnloaded(target: LoginItemTarget, deps: LoginItemDeps): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < 20; i++) {
    if (!(await loginItemLoaded(target, deps)).loaded) return;
    await sleep(250);
  }
  throw new Error(`${target.name} was still loaded 5 s after launchctl bootout`);
}

/**
 * Write the login item and (re)load it. A file there that Synap did not
 * write is refused before anything changes. `update`: an existing item is
 * reloaded (launchd: bootout, then bootstrap; systemd: daemon-reload, then
 * restart).
 */
export async function installLoginItem(plan: LoginItemPlan, deps: LoginItemDeps): Promise<FinishStep> {
  const t0 = Date.now();
  const had = ownedFile(plan);
  const text = plan.os === "darwin" ? renderPlist(plan) : renderUnit(plan);
  fs.mkdirSync(path.dirname(plan.file), { recursive: true, mode: 0o700 });
  if (plan.logFile) fs.mkdirSync(path.dirname(plan.logFile), { recursive: true, mode: 0o700 });
  writeFileAtomic(plan.file, text, { mode: 0o644 });
  if (plan.os === "darwin") {
    const loaded = (await loginItemLoaded(plan, deps)).loaded;
    if (loaded) {
      await must(deps, ["launchctl", "bootout", `${domain(deps)}/${plan.name}`]);
      await waitUnloaded(plan, deps);
    }
    await must(deps, ["launchctl", "bootstrap", domain(deps), plan.file]);
    return { name: `login item ${plan.name}: ${loaded ? "reloaded" : "loaded"}`, ok: true, durationMs: Date.now() - t0 };
  }
  await must(deps, ["systemctl", "--user", "daemon-reload"]);
  if (had.exists) {
    await must(deps, ["systemctl", "--user", "enable", unitName(plan)]);
    await must(deps, ["systemctl", "--user", "restart", unitName(plan)]);
  } else {
    await must(deps, ["systemctl", "--user", "enable", "--now", unitName(plan)]);
  }
  return { name: `login item ${plan.name}: ${had.exists ? "reloaded" : "enabled and started"}`, ok: true, durationMs: Date.now() - t0 };
}

/**
 * Stop the login item and remove its file. Nothing there: nothing to do. A
 * file Synap did not write is refused ({@link NotSynapsFileError}).
 */
export async function removeLoginItem(target: LoginItemTarget, deps: LoginItemDeps): Promise<FinishStep | null> {
  const t0 = Date.now();
  if (!ownedFile(target).exists) return null;
  if (target.os === "darwin") {
    if ((await loginItemLoaded(target, deps)).loaded) {
      await must(deps, ["launchctl", "bootout", `${domain(deps)}/${target.name}`]);
      await waitUnloaded(target, deps);
    }
    fs.rmSync(target.file, { force: true });
  } else {
    await must(deps, ["systemctl", "--user", "disable", "--now", unitName(target)]);
    fs.rmSync(target.file, { force: true });
    await must(deps, ["systemctl", "--user", "daemon-reload"]);
  }
  return { name: `login item ${target.name}: stopped and removed`, ok: true, durationMs: Date.now() - t0 };
}
