/**
 * What the recorder commands do to this Mac: run rsync/ssh, hash a clip, the
 * two launchd agents, and the app download. Every program runs through
 * `execFile` (no shell), with arguments that passed the settings' checks
 * (`SSH_HOST_RE`, `REMOTE_PATH_RE`, `isSafeClipName`).
 */

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REMOTE_PATH_RE, SSH_HOST_RE } from "./settings.js";

export function run(cmd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: opts.timeoutMs ?? 10 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message).toString().trim().split("\n").slice(-3).join(" ");
        reject(new Error(`${path.basename(cmd)} failed: ${detail}`));
        return;
      }
      resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
}

/** SSH that never prompts: a launchd agent has no terminal to type into. */
const SSH = "ssh -o BatchMode=yes -o ConnectTimeout=15";

export function assertRemote(host: string, dir: string): void {
  if (!SSH_HOST_RE.test(host)) throw new Error(`not a host name: ${host}`);
  if (!REMOTE_PATH_RE.test(dir) || dir.split("/").includes("..")) throw new Error(`not a safe remote path: ${dir}`);
}

/**
 * Copy files into `<host>:<dir>/`. rsync writes each file under a temporary
 * name and renames it once whole, so the library never sees half a clip.
 */
export async function rsyncTo(files: string[], host: string, dir: string): Promise<void> {
  assertRemote(host, dir);
  await run("rsync", ["-t", "-e", SSH, ...files, `${host}:${dir.replace(/\/?$/, "/")}`]);
}

/** Copy one remote file down. */
export async function rsyncFrom(host: string, remoteFile: string, localFile: string): Promise<void> {
  assertRemote(host, remoteFile);
  await run("rsync", ["-t", "-e", SSH, `${host}:${remoteFile}`, localFile]);
}

export async function sshRun(host: string, argv: string[]): Promise<string> {
  if (!SSH_HOST_RE.test(host)) throw new Error(`not a host name: ${host}`);
  for (const a of argv) {
    if (!/^[A-Za-z0-9._/:=-]+$/.test(a)) throw new Error(`refusing to send "${a}" to a remote shell`);
  }
  const { stdout } = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, ...argv]);
  return stdout;
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    fs.createReadStream(file)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

// ─── launchd ──────────────────────────────────────────────────────────────────

export const APP_LABEL = "live.synap.recorder";
export const SENDER_LABEL = "live.synap.recorder.sender";
export const APP_NAME = "SynapRecorder.app";

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The recorder app at login, restarted if it crashes (a Quit from its menu stays quit). */
export function appAgentPlist(appPath: string, logFile: string): string {
  return plist({
    Label: APP_LABEL,
    ProgramArguments: [path.join(appPath, "Contents", "MacOS", "SynapRecorder")],
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ProcessType: "Interactive",
    StandardOutPath: logFile,
    StandardErrorPath: logFile,
  });
}

/** `synap record send` every minute. */
export function senderAgentPlist(node: string, cliEntry: string, logFile: string): string {
  return plist({
    Label: SENDER_LABEL,
    ProgramArguments: [node, cliEntry, "record", "send", "--quiet"],
    StartInterval: 60,
    RunAtLoad: true,
    ProcessType: "Background",
    LowPriorityIO: true,
    EnvironmentVariables: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
    StandardOutPath: logFile,
    StandardErrorPath: logFile,
  });
}

type PlistValue = string | number | boolean | string[] | { [k: string]: PlistValue };

function plist(dict: Record<string, PlistValue>): string {
  const render = (v: PlistValue, indent: string): string => {
    if (typeof v === "string") return `${indent}<string>${xml(v)}</string>`;
    if (typeof v === "number") return `${indent}<integer>${v}</integer>`;
    if (typeof v === "boolean") return `${indent}<${v}/>`;
    if (Array.isArray(v)) return `${indent}<array>\n${v.map((x) => render(x, indent + "  ")).join("\n")}\n${indent}</array>`;
    const body = Object.entries(v)
      .map(([k, x]) => `${indent}  <key>${xml(k)}</key>\n${render(x, indent + "  ")}`)
      .join("\n");
    return `${indent}<dict>\n${body}\n${indent}</dict>`;
  };
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' +
    render(dict, "") +
    "\n</plist>\n"
  );
}

export function launchAgentPath(label: string, home: string = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

function domain(): string {
  return `gui/${process.getuid ? process.getuid() : 501}`;
}

/** Load (or reload) a launch agent from its plist. */
export async function bootstrapAgent(label: string, plistFile: string): Promise<void> {
  await bootoutAgent(label);
  await run("launchctl", ["bootstrap", domain(), plistFile]);
}

/** Unload a launch agent; true when it was loaded. */
export async function bootoutAgent(label: string): Promise<boolean> {
  try {
    await run("launchctl", ["bootout", `${domain()}/${label}`]);
    return true;
  } catch (err) {
    // `bootout` of an agent that is not loaded is the one expected failure.
    if (/No such process|Could not find service|not find/i.test((err as Error).message)) return false;
    throw err;
  }
}

export async function agentLoaded(label: string): Promise<boolean> {
  try {
    await run("launchctl", ["print", `${domain()}/${label}`]);
    return true;
  } catch (err) {
    if (/Could not find service|not find/i.test((err as Error).message)) return false;
    throw err;
  }
}

// ─── the app's release ────────────────────────────────────────────────────────

export const RELEASE_REPO = "Synap-core/synap-cli";
export const RELEASE_TAG_PREFIX = "recorder-v";

export interface RecorderRelease {
  tag: string;
  zipUrl: string;
  shaUrl?: string;
}

/** The newest `recorder-v*` release (recorder.yml publishes one per version). */
export function pickRecorderRelease(releases: unknown): RecorderRelease | null {
  if (!Array.isArray(releases)) throw new Error("GitHub answered something other than a list of releases");
  for (const r of releases as Array<Record<string, unknown>>) {
    const tag = String(r.tag_name ?? "");
    if (!tag.startsWith(RELEASE_TAG_PREFIX) || r.draft) continue;
    const assets = Array.isArray(r.assets) ? (r.assets as Array<Record<string, unknown>>) : [];
    const zip = assets.find((a) => a.name === "SynapRecorder.zip");
    if (!zip) continue;
    const sha = assets.find((a) => a.name === "SynapRecorder.zip.sha256");
    return {
      tag,
      zipUrl: String(zip.browser_download_url),
      ...(sha ? { shaUrl: String(sha.browser_download_url) } : {}),
    };
  }
  return null;
}

export async function findRecorderRelease(fetchImpl: typeof fetch = fetch): Promise<RecorderRelease | null> {
  const res = await fetchImpl(`https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=50`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "synap-cli" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GitHub releases: HTTP ${res.status}`);
  return pickRecorderRelease(await res.json());
}

export async function download(url: string, to: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(url, { headers: { "User-Agent": "synap-cli" }, signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) throw new Error(`download ${url}: HTTP ${res.status}`);
  fs.writeFileSync(to, Buffer.from(await res.arrayBuffer()));
}
