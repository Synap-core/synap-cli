/**
 * `synap worker install | start | stop | status | uninstall` — the agent on
 * this Mac as a login service, so it runs without a terminal (founder,
 * 2026-11-01, session b9dd6a84: "Both").
 *
 * The service is a launchd LaunchAgent, one per agent:
 *   ~/Library/LaunchAgents/live.synap.worker-<agent>.plist
 *   label live.synap.worker-<agent>, domain gui/<uid>
 * It runs `<node> <synap> worker --agent <agent> …` with the flags given to
 * `install`, starts at login (RunAtLoad) and is restarted when it stops
 * (KeepAlive, at most every 30 s: ThrottleInterval). Its output goes to
 * ~/.synap/worker/<agent>/worker.log, next to the worker's state.
 *
 * The plist never holds a secret: it is a plain file any program of this user
 * can read. The worker reads its key from ~/.synap as it does in a terminal;
 * `--env` refuses a name that looks like a secret.
 *
 * Stop = `launchctl disable` + `bootout`, never `kill`: with KeepAlive, launchd
 * restarts a killed worker after the throttle, so a kill would not stop it. The
 * disable keeps it stopped after a restart too, until `start` (enable +
 * bootstrap) or `install` brings it back. Start on a loaded service that is not
 * running = `kickstart`.
 *
 * Every launchctl call goes through an injected runner, so the tests never
 * touch the real launchd.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../lib/atomic-file.js";
import { AGENT_NAME, savedAgentsById, unknownAgentMessage } from "../lib/agents-config.js";
import { findOnPath } from "./worker-github-broker.js";
import { engineForSavedAgent } from "./worker.js";
import { liveRunsHere, parseProtocols } from "./worker-state.js";
import { engineLine, writeEnginePin, type WorkerEngine } from "./worker-engine.js";

export const LABEL_PREFIX = "live.synap.worker-";
/** Every worker service file this command recognises, its own and a hand-made one. */
const SERVICE_FILE = /^live\.synap\.worker[-.].*\.plist$/;

// ─── names and paths ──────────────────────────────────────────────────────────

export function serviceLabel(agent: string): string {
  if (!AGENT_NAME.test(agent)) {
    throw new Error(`"${agent}" cannot name a service: use letters, digits, dot, dash or underscore.`);
  }
  return `${LABEL_PREFIX}${agent}`;
}

export function launchAgentsDir(home: string): string {
  return path.join(home, "Library", "LaunchAgents");
}

export function plistPathFor(home: string, label: string): string {
  return path.join(launchAgentsDir(home), `${label}.plist`);
}

export function workerLogPath(home: string, agent: string): string {
  return path.join(home, ".synap", "worker", agent, "worker.log");
}

/** `~/x` → `<home>/x`; a relative path → absolute against `cwd`. */
export function absolutePath(p: string, home: string, cwd: string): string {
  const expanded = p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
  return path.resolve(cwd, expanded);
}

// ─── what the service runs ────────────────────────────────────────────────────

/** The `synap worker` flags a service carries (not --once or --dry-run: a service runs for good). */
export interface ServiceOptions {
  agent: string;
  interval?: string;
  cwd?: string;
  workRoot?: string;
  maxParallel?: string;
  claudeBin?: string;
  claudeConfigDir?: string;
  accounts?: string;
  allowedTools?: string;
  skipPermissions?: boolean;
  /** Which runs this computer takes (`code`, `work-folder`); absent = the worker's default, every protocol. */
  protocols?: string;
  /** How long a run may take (`--run-timeout`). */
  runTimeout?: string;
  /** Extra environment for the service, KEY=VALUE each. Never a secret. */
  env?: string[];
}

export interface ServiceContext {
  home: string;
  /** Where relative paths given on the command line are resolved. */
  cwd: string;
  /** The node binary that runs synap (process.execPath). */
  nodePath: string;
  /** The synap entry this command was started as (process.argv[1]). */
  synapPath: string;
  /** The PATH to look `claude` up on when --claude-bin is a bare name. */
  searchPath?: string;
  /**
   * What the agent's template starts (`resolveWorkerEngine`). A program engine
   * is pinned by its absolute path's folder on the service's PATH and carries
   * no --claude-bin; absent = Claude Code.
   */
  engine?: WorkerEngine;
}

export interface ServiceSpec {
  label: string;
  agent: string;
  programArguments: string[];
  environment: Record<string, string>;
  workingDirectory: string;
  logPath: string;
}

const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
const SYSTEM_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** A synap entry a service can keep running from, or why not. */
export function checkSynapEntry(synapPath: string, then = "synap worker install"): string | null {
  if (/\.[cm]?tsx?$/.test(synapPath)) {
    return `This synap runs from source (${synapPath}). Install it first (${CLI_INSTALL_COMMAND}), then run \`${then}\` from that one.`;
  }
  if (/[/\\]_npx[/\\]/.test(synapPath)) {
    return `This synap runs from npx's cache (${synapPath}), which can be emptied at any time. Install it first (${CLI_INSTALL_COMMAND}), then run \`${then}\` again.`;
  }
  return null;
}

/** The one command that installs this CLI for good (a service runs that copy, never npx's cache). */
export const CLI_INSTALL_COMMAND = "npm install -g @synap-core/cli";

export function buildServiceSpec(opts: ServiceOptions, ctx: ServiceContext): ServiceSpec {
  const label = serviceLabel(opts.agent);
  const entryProblem = checkSynapEntry(ctx.synapPath);
  if (entryProblem) throw new Error(entryProblem);
  const abs = (p: string) => absolutePath(p, ctx.home, ctx.cwd);

  // launchd starts with a bare PATH: `claude` is pinned to an absolute path, another
  // engine's program by its folder on the service's PATH (the worker finds it there).
  const program = ctx.engine?.kind === "program" ? ctx.engine.programPath : undefined;
  const claudeName = opts.claudeBin ?? "claude";
  const claudeBin = program
    ? undefined
    : claudeName.includes("/")
      ? abs(claudeName)
      : (findOnPath(claudeName, ctx.searchPath, "/nonexistent") ?? claudeName);

  const args = [ctx.nodePath, ctx.synapPath, "worker", "--agent", opts.agent];
  if (opts.interval) args.push("--interval", opts.interval);
  if (opts.cwd) args.push("--cwd", abs(opts.cwd));
  if (opts.workRoot) args.push("--work-root", abs(opts.workRoot));
  if (opts.maxParallel) args.push("--max-parallel", opts.maxParallel);
  if (claudeBin) args.push("--claude-bin", claudeBin);
  if (opts.claudeConfigDir) args.push("--claude-config-dir", abs(opts.claudeConfigDir));
  if (opts.accounts) args.push("--accounts", abs(opts.accounts));
  if (opts.allowedTools) args.push("--allowed-tools", opts.allowedTools);
  if (opts.skipPermissions) args.push("--skip-permissions");
  // Checked here, not at the first restart: a typo must never become a service that dies every 30 s.
  if (opts.protocols !== undefined) args.push("--protocols", [...parseProtocols(opts.protocols)].join(","));
  if (opts.runTimeout) args.push("--run-timeout", opts.runTimeout);

  const pathDirs = [
    path.dirname(ctx.nodePath),
    ...(program ? [path.dirname(program)] : []),
    ...(claudeBin?.includes("/") ? [path.dirname(claudeBin)] : []),
    path.join(ctx.home, ".local", "bin"),
    ...SYSTEM_PATH,
  ];
  const environment: Record<string, string> = {
    HOME: ctx.home,
    PATH: [...new Set(pathDirs)].join(":"),
  };
  for (const pair of opts.env ?? []) {
    const eq = pair.indexOf("=");
    const name = eq > 0 ? pair.slice(0, eq) : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`--env takes NAME=value, got "${pair}".`);
    if (name === "HOME" || name === "PATH") throw new Error(`--env cannot set ${name}: the service sets it.`);
    if (SECRET_NAME.test(name)) {
      throw new Error(
        `--env ${name} looks like a secret, and the service file can be read by any program on this Mac. ` +
          `The worker reads its key from ~/.synap; a Claude token goes in the accounts file (--accounts).`
      );
    }
    environment[name] = pair.slice(eq + 1);
  }

  return {
    label,
    agent: opts.agent,
    programArguments: args,
    environment,
    workingDirectory: ctx.home,
    logPath: workerLogPath(ctx.home, opts.agent),
  };
}

// ─── the plist ────────────────────────────────────────────────────────────────

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function unxml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function renderPlist(spec: ServiceSpec): string {
  const str = (v: string) => `<string>${xml(v)}</string>`;
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<!-- Written by \`synap worker install\`. Change it with that command, not by hand. -->`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>${str(spec.label)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...spec.programArguments.map((a) => `    ${str(a)}`),
    `  </array>`,
    `  <key>WorkingDirectory</key>${str(spec.workingDirectory)}`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(spec.environment).map(([k, v]) => `    <key>${xml(k)}</key>${str(v)}`),
    `  </dict>`,
    `  <key>RunAtLoad</key><true/>`,
    `  <key>KeepAlive</key><true/>`,
    `  <key>ThrottleInterval</key><integer>30</integer>`,
    `  <key>ProcessType</key><string>Interactive</string>`,
    `  <key>StandardOutPath</key>${str(spec.logPath)}`,
    `  <key>StandardErrorPath</key>${str(spec.logPath)}`,
    `</dict>`,
    `</plist>`,
    ``,
  ];
  return lines.join("\n");
}

export interface ParsedPlist {
  label?: string;
  programArguments: string[];
  agent?: string;
  logPath?: string;
  /** The PATH the service runs with. */
  searchPath?: string;
}

/** Reads what this command needs from a worker plist, ours or one made by hand. */
export function parsePlist(text: string): ParsedPlist {
  const keyString = (key: string) => {
    const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text);
    return m ? unxml(m[1]) : undefined;
  };
  const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  const programArguments = arr ? [...arr[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1])) : [];
  const i = programArguments.indexOf("--agent");
  const inline = programArguments.find((a) => a.startsWith("--agent="));
  const agent = i >= 0 ? programArguments[i + 1] : inline?.slice("--agent=".length);
  return { label: keyString("Label"), programArguments, agent, logPath: keyString("StandardOutPath"), searchPath: keyString("PATH") };
}

// ─── launchctl ────────────────────────────────────────────────────────────────

export interface LaunchctlResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Launchctl = (args: string[]) => Promise<LaunchctlResult>;

export const defaultLaunchctl: Launchctl = (args) =>
  new Promise((resolve) => {
    execFile("launchctl", args, { timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });

export interface ServiceDeps {
  home: string;
  uid: number;
  platform: NodeJS.Platform;
  launchctl: Launchctl;
  sleep?: (ms: number) => Promise<void>;
}

export interface LaunchdState {
  state?: string;
  pid?: number;
  /** null = it never exited. */
  lastExitCode?: number | null;
  runs?: number;
}

/** The service's own lines of `launchctl print gui/<uid>/<label>` (its nested blocks come after). */
export function parseLaunchctlPrint(text: string): LaunchdState {
  const out: LaunchdState = {};
  const state = /^\s*state = (.+?)\s*$/m.exec(text);
  if (state) out.state = state[1];
  const pid = /^\s*pid = (\d+)/m.exec(text);
  if (pid) out.pid = Number(pid[1]);
  const runs = /^\s*runs = (\d+)/m.exec(text);
  if (runs) out.runs = Number(runs[1]);
  const last = /^\s*last exit code = (.+)$/m.exec(text);
  if (last) {
    const n = /^-?\d+/.exec(last[1].trim());
    out.lastExitCode = n ? Number(n[0]) : null;
  }
  return out;
}

/** Labels `launchctl print-disabled gui/<uid>` lists as disabled. */
export function parseDisabled(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/"([^"]+)"\s*=>\s*(disabled|true)\b/g)) out.add(m[1]);
  return out;
}

const domain = (deps: ServiceDeps) => `gui/${deps.uid}`;
const target = (deps: ServiceDeps, label: string) => `gui/${deps.uid}/${label}`;

export async function printService(deps: ServiceDeps, label: string): Promise<LaunchdState | null> {
  const r = await deps.launchctl(["print", target(deps, label)]);
  return r.code === 0 ? parseLaunchctlPrint(r.stdout) : null;
}

/** `launchctl kickstart -k`: the running service is killed and started again now (on the version installed). */
export function restartService(deps: ServiceDeps, label: string): Promise<LaunchctlResult> {
  return deps.launchctl(["kickstart", "-k", target(deps, label)]);
}

async function must(deps: ServiceDeps, args: string[], what: string): Promise<void> {
  const r = await deps.launchctl(args);
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim() || `exit ${r.code}`;
    throw new Error(`${what} failed: launchctl ${args.join(" ")}: ${why}`);
  }
}

/** bootout returns before launchd has let go; a bootstrap right after can fail with "Input/output error". */
async function bootoutAndWait(deps: ServiceDeps, label: string): Promise<void> {
  await must(deps, ["bootout", target(deps, label)], "Stopping the service");
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < 20; i++) {
    if (!(await printService(deps, label))) return;
    await sleep(250);
  }
  throw new Error(`launchd still holds ${label} 5 s after it was stopped. Try again in a moment.`);
}

function requireMac(deps: ServiceDeps, cmd: string): void {
  if (deps.platform !== "darwin") {
    throw new Error(`\`synap worker ${cmd}\` manages a macOS login service, and this computer runs ${deps.platform}.`);
  }
}

// ─── finding the services on this Mac ─────────────────────────────────────────

export interface InstalledService {
  label: string;
  plistPath: string;
  agent?: string;
  logPath?: string;
  content: string;
}

/** Every worker service file in ~/Library/LaunchAgents, ours and hand-made ones. */
export function findServices(home: string): InstalledService[] {
  const dir = launchAgentsDir(home);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: InstalledService[] = [];
  for (const name of names.filter((n) => SERVICE_FILE.test(n)).sort()) {
    const plistPath = path.join(dir, name);
    const content = fs.readFileSync(plistPath, "utf8");
    const parsed = parsePlist(content);
    out.push({
      label: parsed.label ?? name.replace(/\.plist$/, ""),
      plistPath,
      agent: parsed.agent,
      logPath: parsed.logPath,
      content,
    });
  }
  return out;
}

/** The service that runs this agent: ours first, else one made another way. */
export function serviceForAgent(home: string, agent: string): InstalledService | undefined {
  const all = findServices(home).filter((s) => s.agent === agent);
  return all.find((s) => s.label === `${LABEL_PREFIX}${agent}`) ?? all[0];
}

function pickServices(home: string, agent: string | undefined): InstalledService[] {
  if (!agent) return findServices(home);
  const svc = serviceForAgent(home, agent);
  if (!svc) throw new Error(`No service runs the agent ${agent} on this Mac. Set one up with \`synap worker install --agent ${agent}\`.`);
  return [svc];
}

// ─── install ──────────────────────────────────────────────────────────────────

export type InstallAction = "installed" | "updated" | "unchanged" | "started";

export interface InstallResult {
  action: InstallAction;
  label: string;
  plistPath: string;
  logPath: string;
  /** Services made another way for the same agent that --replace took out (label → where the old file was kept). */
  replaced: Array<{ label: string; keptAt: string }>;
}

export async function installService(
  spec: ServiceSpec,
  deps: ServiceDeps,
  opts: { replace?: boolean } = {}
): Promise<InstallResult> {
  requireMac(deps, "install");
  const plistPath = plistPathFor(deps.home, spec.label);
  const content = renderPlist(spec);

  // Two services for one agent would both claim its sessions.
  const others = findServices(deps.home).filter((s) => s.agent === spec.agent && s.label !== spec.label);
  if (others.length && !opts.replace) {
    const list = others.map((s) => `${s.label} (${s.plistPath})`).join(", ");
    throw new Error(
      `The agent ${spec.agent} already runs as another service on this Mac: ${list}. ` +
        `Two would claim the same sessions. Run again with --replace to swap it for this one (its file is kept in ~/.synap/worker/${spec.agent}/).`
    );
  }
  const replaced: InstallResult["replaced"] = [];
  for (const old of others) {
    if (await printService(deps, old.label)) await bootoutAndWait(deps, old.label);
    const keptAt = path.join(path.dirname(spec.logPath), `replaced-${path.basename(old.plistPath)}`);
    fs.mkdirSync(path.dirname(keptAt), { recursive: true });
    fs.renameSync(old.plistPath, keptAt);
    replaced.push({ label: old.label, keptAt });
  }

  let existing: string | null = null;
  try {
    existing = fs.readFileSync(plistPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const loaded = (await printService(deps, spec.label)) !== null;
  const same = existing === content;
  if (same && loaded) return { action: "unchanged", label: spec.label, plistPath, logPath: spec.logPath, replaced };

  fs.mkdirSync(path.dirname(spec.logPath), { recursive: true });
  if (!same) {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    writeFileAtomic(plistPath, content, { mode: 0o644 });
  }
  if (loaded) await bootoutAndWait(deps, spec.label);
  // A `synap worker stop` disabled it; installing means it should run.
  await must(deps, ["enable", target(deps, spec.label)], "Enabling the service");
  await must(deps, ["bootstrap", domain(deps), plistPath], "Starting the service");
  const action: InstallAction = same ? "started" : existing === null ? "installed" : loaded ? "updated" : "installed";
  return { action, label: spec.label, plistPath, logPath: spec.logPath, replaced };
}

// ─── start / stop / uninstall / status ────────────────────────────────────────

export interface ServiceOutcome {
  agent?: string;
  label: string;
  /** started | already running | stopped | already stopped | removed */
  result: string;
  pid?: number;
}

export async function startServices(deps: ServiceDeps, agent?: string): Promise<ServiceOutcome[]> {
  requireMac(deps, "start");
  const out: ServiceOutcome[] = [];
  for (const svc of pickServices(deps.home, agent)) {
    await must(deps, ["enable", target(deps, svc.label)], "Enabling the service");
    const now = await printService(deps, svc.label);
    if (!now) {
      await must(deps, ["bootstrap", domain(deps), svc.plistPath], "Starting the service");
    } else if (now.state === "running") {
      out.push({ agent: svc.agent, label: svc.label, result: "already running", pid: now.pid });
      continue;
    } else {
      await must(deps, ["kickstart", target(deps, svc.label)], "Starting the service");
    }
    const after = await printService(deps, svc.label);
    out.push({ agent: svc.agent, label: svc.label, result: "started", pid: after?.pid });
  }
  return out;
}

export async function stopServices(deps: ServiceDeps, agent?: string): Promise<ServiceOutcome[]> {
  requireMac(deps, "stop");
  const out: ServiceOutcome[] = [];
  for (const svc of pickServices(deps.home, agent)) {
    // Disabled first: a bootout alone would load it again at the next login.
    await must(deps, ["disable", target(deps, svc.label)], "Disabling the service");
    if (await printService(deps, svc.label)) {
      await bootoutAndWait(deps, svc.label);
      out.push({ agent: svc.agent, label: svc.label, result: "stopped" });
    } else {
      out.push({ agent: svc.agent, label: svc.label, result: "already stopped" });
    }
  }
  return out;
}

/** Boot out and remove one service by its label (the computer's waker, `live.synap.waker`). */
export async function uninstallByLabel(deps: ServiceDeps, label: string): Promise<boolean> {
  requireMac(deps, "uninstall");
  const plistPath = plistPathFor(deps.home, label);
  const existed = fs.existsSync(plistPath);
  if (await printService(deps, label)) await bootoutAndWait(deps, label);
  fs.rmSync(plistPath, { force: true });
  return existed;
}

export async function uninstallService(deps: ServiceDeps, agent: string): Promise<ServiceOutcome & { logPath?: string }> {
  requireMac(deps, "uninstall");
  const [svc] = pickServices(deps.home, agent);
  if (await printService(deps, svc.label)) await bootoutAndWait(deps, svc.label);
  fs.rmSync(svc.plistPath, { force: true });
  return { agent: svc.agent, label: svc.label, result: "removed", logPath: svc.logPath };
}

export interface ServiceStatus {
  agent?: string;
  label: string;
  plistPath: string;
  logPath?: string;
  loaded: boolean;
  /** Stopped with `synap worker stop`: it stays stopped at login. */
  disabled: boolean;
  state?: string;
  pid?: number;
  lastExitCode?: number | null;
  runs?: number;
}

export async function serviceStatuses(deps: ServiceDeps, agent?: string): Promise<ServiceStatus[]> {
  requireMac(deps, "status");
  const services = pickServices(deps.home, agent);
  if (!services.length) return [];
  const dis = await deps.launchctl(["print-disabled", domain(deps)]);
  const disabled = dis.code === 0 ? parseDisabled(dis.stdout) : new Set<string>();
  const out: ServiceStatus[] = [];
  for (const svc of services) {
    const now = await printService(deps, svc.label);
    out.push({
      agent: svc.agent,
      label: svc.label,
      plistPath: svc.plistPath,
      logPath: svc.logPath,
      loaded: now !== null,
      disabled: disabled.has(svc.label),
      ...(now ?? {}),
    });
  }
  return out;
}

// ─── words ────────────────────────────────────────────────────────────────────

export function tildify(p: string, home: string): string {
  return p === home ? "~" : p.startsWith(home + "/") ? `~${p.slice(home.length)}` : p;
}

export function installMessage(r: InstallResult, agent: string, home: string): string {
  const head: Record<InstallAction, string> = {
    installed: `The agent ${agent} now runs on this Mac without a terminal: it starts when you log in and restarts if it stops.`,
    updated: `The agent ${agent} restarted with the new settings. A run in progress was stopped with it.`,
    unchanged: `Nothing to change: the agent ${agent} already runs as a service with these settings.`,
    started: `The service for ${agent} was set up but not running. It runs now.`,
  };
  const lines = [head[r.action]];
  for (const old of r.replaced) lines.push(`  Replaced ${old.label} (its file is kept at ${tildify(old.keptAt, home)}).`);
  lines.push(`  Service: ${r.label}`, `  Log:     ${tildify(r.logPath, home)}`);
  return lines.join("\n");
}

export function statusLine(s: ServiceStatus, home: string): string {
  const who = s.agent ?? "(unknown agent)";
  let state: string;
  if (s.state === "running") state = `running (pid ${s.pid ?? "?"})`;
  // Seen on a real Mac right after a (re)start: state = xpcproxy, with a pid.
  else if (s.pid) state = `starting (pid ${s.pid})`;
  else if (s.loaded) state = s.lastExitCode != null ? `not running, last exit ${s.lastExitCode}` : "not running";
  else state = s.disabled ? "stopped (stays stopped at login)" : "not loaded (starts at next login)";
  const log = s.logPath ? ` · log ${tildify(s.logPath, home)}` : "";
  return `${who}  ${state}  · ${s.label}${log}`;
}

/** What to run instead on a computer that is not a Mac. */
export function notMacMessage(platform: string, spec: Pick<ServiceSpec, "programArguments">): string {
  const cmd = spec.programArguments.map((a) => (/^[\w./:=@,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
  return (
    `\`synap worker install\` sets up a macOS login service, and this computer runs ${platform}. ` +
    `Keep the agent running with this computer's service manager (on Linux, a systemd user unit with Restart=always) running:\n  ${cmd}`
  );
}

// ─── the commands ─────────────────────────────────────────────────────────────

export function liveDeps(): ServiceDeps {
  return { home: os.homedir(), uid: process.getuid?.() ?? 0, platform: process.platform, launchctl: defaultLaunchctl };
}

export async function workerInstallCommand(
  opts: ServiceOptions & { replace?: boolean; runtime?: string }
): Promise<void> {
  const unknown = unknownAgentMessage(opts.agent);
  // --runtime asks the pod for the agent on its first run; a service restarting every 30 s must never
  // ask again and again, so that first run happens once, in a terminal, before the service exists.
  if (unknown && opts.runtime) {
    throw new Error(
      `${unknown}\nRun \`synap worker --agent ${opts.agent} --runtime ${opts.runtime} --once\` in a terminal first, then \`synap worker install\`.`
    );
  }
  if (unknown) throw new Error(unknown);
  const deps = liveDeps();
  // The program the agent's template starts, read as the worker reads it: a missing one is refused here,
  // not by a service that would die every 30 s.
  const engine = await engineForSavedAgent(opts.agent, process.env.PATH);
  const spec = buildServiceSpec(opts, {
    home: deps.home,
    cwd: process.cwd(),
    nodePath: process.execPath,
    synapPath: path.resolve(process.argv[1] ?? ""),
    searchPath: process.env.PATH,
    engine,
  });
  if (deps.platform !== "darwin") throw new Error(notMacMessage(deps.platform, spec));
  const r = await installService(spec, deps, { replace: opts.replace });
  // Installing is the person accepting what runs: the pin is (re)written here, and only here or on a first run.
  writeEnginePin(deps.home, opts.agent, engine);
  console.log(installMessage(r, opts.agent, deps.home));
  console.log(`  Starts: ${engineLine(engine)}`);
}

export async function workerStartCommand(opts: { agent?: string }): Promise<void> {
  const deps = liveDeps();
  const out = await startServices(deps, opts.agent);
  if (!out.length) return void console.log("No agent runs as a service on this Mac. Set one up with `synap worker install --agent <name>`.");
  for (const o of out) {
    const pid = o.pid ? ` (pid ${o.pid})` : "";
    console.log(o.result === "started" ? `The agent ${o.agent ?? o.label} is running${pid}.` : `The agent ${o.agent ?? o.label} was already running${pid}.`);
  }
}

export async function workerStopCommand(opts: { agent?: string }): Promise<void> {
  const deps = liveDeps();
  const out = await stopServices(deps, opts.agent);
  if (!out.length) return void console.log("No agent runs as a service on this Mac.");
  for (const o of out) {
    const who = o.agent ?? o.label;
    const again = o.agent ? ` --agent ${o.agent}` : "";
    console.log(
      o.result === "stopped"
        ? `The agent ${who} is stopped, and stays stopped after a restart until \`synap worker start${again}\`. A run in progress was stopped with it.`
        : `The agent ${who} was not running. It stays stopped until \`synap worker start${again}\`.`
    );
  }
}

export async function workerUninstallCommand(opts: { agent?: string }): Promise<void> {
  if (!opts.agent) throw new Error("Name the agent to remove: `synap worker uninstall --agent <name>`.");
  const deps = liveDeps();
  const r = await uninstallService(deps, opts.agent);
  const log = r.logPath ? ` Its log stays at ${tildify(r.logPath, deps.home)}.` : "";
  console.log(`The agent ${opts.agent} no longer runs as a service on this Mac (${r.label} removed).${log}`);
}

export async function workerStatusCommand(opts: { agent?: string; json?: boolean }): Promise<void> {
  const deps = liveDeps();
  const all = await serviceStatuses(deps, opts.agent);
  if (opts.json) return void console.log(JSON.stringify(all, null, 2));
  if (!all.length) return void console.log("No agent runs as a service on this Mac. Set one up with `synap worker install --agent <name>`.");
  for (const s of all) console.log(statusLine(s, deps.home));
}

// ─── retiring the per-agent services (founder decision 99fec634, choice 4) ────

/**
 * The per-agent worker services are retired: the waker is the only path that
 * starts this computer's agents. A `live.synap.worker-<agent>` service left
 * beside the waker keeps the agent "live" on the pod while it takes only the
 * runs its own flags allow, so work handed to the agent that it does not take
 * is never started and nobody hears why (finding ac021115). `synap waker
 * install` (and `synap init`, which runs it) retires them; `synap doctor`
 * reports any still here.
 */

/** Where a retired service's file is kept: `~/.synap/retired/`. */
export function retiredDir(home: string): string {
  return path.join(home, ".synap", "retired");
}

/**
 * The program of a service file runs `synap worker --agent <name>` (`<node>
 * <synap> worker …`), not another program under a synap-like name.
 */
export function runsSynapWorker(args: string[]): boolean {
  const i = args.indexOf("worker");
  if (i <= 0 || !args.slice(0, i).some((a) => path.basename(a) === "synap" || /[/\\]@synap-core[/\\]cli[/\\]/.test(a))) return false;
  const rest = args.slice(i + 1);
  return rest.some((a, j) => (a === "--agent" && !!rest[j + 1]) || (a.startsWith("--agent=") && a.length > "--agent=".length));
}

/** A per-agent worker service on this computer: a launchd plist (Mac) or a systemd user unit (Linux). */
export interface WorkerServiceFile {
  kind: "launchd" | "systemd";
  /** The launchd label, or the unit's name. */
  label: string;
  file: string;
  agent?: string;
  /** What it ran with beyond `--agent <name>`: flags the waker does not pass to the workers it starts. */
  flags: string[];
}

/** systemd user units named for a worker (`synap-worker-<agent>.service`). */
const WORKER_UNIT_FILE = /^synap-worker[-.].*\.service$/;

/** The flags a worker service ran with that the waker does not pass: all but `--agent` and `--protocols` (the waker passes its own). */
function flagsBeyondAgent(args: string[]): string[] {
  const rest = args.slice(args.indexOf("worker") + 1);
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--agent" || rest[i] === "--protocols") {
      i++;
      continue;
    }
    if (rest[i].startsWith("--agent=") || rest[i].startsWith("--protocols=")) continue;
    out.push(rest[i]);
  }
  return out;
}

/** Every per-agent service here whose program runs `synap worker`; nothing else (the waker, claude-switch, a recorder) is ever listed. */
export async function findWorkerServices(home: string, platform: NodeJS.Platform): Promise<WorkerServiceFile[]> {
  if (platform === "darwin") {
    return findServices(home).flatMap((s) => {
      const args = parsePlist(s.content).programArguments;
      return runsSynapWorker(args) ? [{ kind: "launchd" as const, label: s.label, file: s.plistPath, agent: s.agent, flags: flagsBeyondAgent(args) }] : [];
    });
  }
  if (platform !== "linux") return [];
  const dir = path.join(home, ".config", "systemd", "user");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const { unitExecStart } = await import("./waker.js");
  const out: WorkerServiceFile[] = [];
  for (const name of names.filter((n) => WORKER_UNIT_FILE.test(n)).sort()) {
    const file = path.join(dir, name);
    const args = unitExecStart(fs.readFileSync(file, "utf8"));
    if (!runsSynapWorker(args)) continue;
    const i = args.indexOf("--agent");
    const inline = args.find((a) => a.startsWith("--agent="));
    const agent = i >= 0 ? args[i + 1] : inline?.slice("--agent=".length);
    out.push({ kind: "systemd", label: name, file, agent, flags: flagsBeyondAgent(args) });
  }
  return out;
}

export interface RetireOutcome {
  /** The service, or none when the services could not be listed at all. */
  service?: WorkerServiceFile;
  result: "retired" | "kept" | "failed";
  /** Where its file was kept (`retired`). */
  keptAt?: string;
  /** Why it was kept or why retiring it failed. */
  why?: string;
  /** One line for the person. */
  line: string;
}

/** Where a retired service's file is copied: `~/.synap/retired/<time>-<file>`, never over an earlier copy. */
function retiredPath(home: string, file: string, now: number): string {
  return path.join(retiredDir(home), `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${path.basename(file)}`);
}

/**
 * Stops and removes every per-agent worker service here, in this order: its
 * file copied under `~/.synap/retired/` (never over another copy), the service
 * stopped, the file removed. KEPT, and said, are:
 *  - every service while `hold` names why (the waker starts nothing yet:
 *    "Wakes agents" is off), so no agent is left with nothing to start it;
 *  - a service whose agent the waker cannot start here (not saved on this
 *    computer under an agent id: `startable`);
 *  - a service whose agent has a run working now (stopping the service would
 *    stop the run), or whose agent's state cannot be read.
 * A launchd service whose state cannot be asked (any answer but loaded or "not
 * found") is left as it is. Never throws: what it could not do is a `failed`
 * outcome, said, so a retirement never fails the waker's install.
 *
 * Known race: a run that starts between the busy check and the stop (at most
 * the ~5 s of a bootout) is stopped with its service.
 */
export async function retireWorkerServices(d: {
  service: ServiceDeps;
  /** systemd's runner on Linux. */
  run?: import("./waker.js").RunCommand;
  /** What runs for this agent now, as one line, or null when nothing does (default: its worker state). THROWS when unreadable. */
  busy?: (agent: string) => string | null;
  /** The waker can start this agent here: it is saved on this computer with an agent id (default: `savedAgentsById`). */
  startable?: (agent: string) => boolean;
  /** Keep every service, for this reason (the waker starts nothing yet). */
  hold?: string;
  now?: () => number;
}): Promise<RetireOutcome[]> {
  const home = d.service.home;
  const out: RetireOutcome[] = [];
  let services: WorkerServiceFile[];
  let waker: typeof import("./waker.js");
  try {
    waker = await import("./waker.js");
    services = await findWorkerServices(home, d.service.platform);
  } catch (err) {
    const msg = (err as Error).message;
    return [{ result: "failed", why: msg, line: `This computer's old worker services could not be listed (${msg}); none was retired.` }];
  }
  const busy = d.busy ?? ((agent: string) => waker.liveRunsLine(liveRunsHere([agent], home)));
  const startable = d.startable ?? ((agent: string) => [...savedAgentsById().values()].includes(agent));
  const now = d.now ?? Date.now;
  const run = d.run ?? waker.defaultRunCommand;
  let reload = false;
  for (const svc of services) {
    const who = `${svc.label}${svc.agent ? ` (agent ${svc.agent})` : ""}`;
    const kept = (why: string, then: string) => out.push({ service: svc, result: "kept", why, line: `Kept the old worker service ${who} for now: ${why}. ${then}` });
    if (d.hold) {
      kept(d.hold, "It is retired by `synap waker install` once the waker starts this computer's agents.");
      continue;
    }
    const agent = svc.agent!;
    let canStart: boolean;
    try {
      canStart = startable(agent);
    } catch (err) {
      // The saved agents cannot be read (~/.synap config): whether the waker can start it cannot be told.
      kept(`whether the waker can start ${agent} cannot be read (${(err as Error).message})`, "Run `synap doctor`, then `synap waker install` again.");
      continue;
    }
    if (!canStart) {
      kept(`the waker cannot start ${agent}: it is not saved on this computer`, `Run \`synap agents add ${agent}\` on this computer, then \`synap waker install\`.`);
      continue;
    }
    let why: string | null;
    try {
      why = busy(agent);
    } catch (err) {
      why = `whether ${agent} works now cannot be read (${(err as Error).message})`;
    }
    if (why) {
      kept(why, "Run `synap waker install` again once it has finished.");
      continue;
    }
    try {
      let loaded = false;
      if (svc.kind === "launchd") {
        const r = await d.service.launchctl(["print", `gui/${d.service.uid}/${svc.label}`]);
        // 113: launchd does not know it (not loaded). Any other refusal: its state cannot be told, so nothing is touched.
        if (r.code !== 0 && r.code !== 113) {
          out.push({
            service: svc,
            result: "failed",
            why: `launchctl print exit ${r.code}`,
            line: `The old worker service ${who} was left as it is: launchd could not be asked about it (launchctl print exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 120)}).`,
          });
          continue;
        }
        loaded = r.code === 0;
      }
      const keptAt = retiredPath(home, svc.file, now());
      fs.mkdirSync(path.dirname(keptAt), { recursive: true, mode: 0o700 });
      fs.copyFileSync(svc.file, keptAt, fs.constants.COPYFILE_EXCL);
      if (svc.kind === "launchd") {
        if (loaded) await bootoutAndWait(d.service, svc.label);
      } else {
        const r = await run("systemctl", ["--user", "disable", "--now", svc.label]);
        if (r.code !== 0) throw new Error(`systemctl --user disable --now ${svc.label}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
        reload = true;
      }
      fs.rmSync(svc.file, { force: true });
      const flags = svc.flags.length ? ` It ran with ${svc.flags.join(" ")}, which the waker does not pass to the workers it starts.` : "";
      out.push({
        service: svc,
        result: "retired",
        keptAt,
        line: `Retired the old worker service ${who}: the waker starts this computer's agents now. Its file is kept at ${tildify(keptAt, home)}.${flags}`,
      });
    } catch (err) {
      const msg = (err as Error).message;
      out.push({ service: svc, result: "failed", why: msg, line: `The old worker service ${who} could not be retired: ${msg}` });
    }
  }
  if (reload) await run("systemctl", ["--user", "daemon-reload"]);
  return out;
}
