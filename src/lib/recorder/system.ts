/**
 * What the recorder commands do to this Mac: run rsync/ssh and hash a clip.
 * Every program runs through `execFile` (no shell), with arguments that
 * passed the settings' checks (`SSH_HOST_RE`, `REMOTE_PATH_RE`,
 * `isSafeClipName`). The app's download, signature check and login item are
 * Synap's runner's since the recorder is a capability (`screen-recorder`):
 * only the labels of the earlier install's LaunchAgents stay, so `synap
 * record install` can retire them.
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

// ─── the earlier install's LaunchAgents (retired by `synap record install`) ────

export const APP_LABEL = "live.synap.recorder";
export const SENDER_LABEL = "live.synap.recorder.sender";
export const APP_NAME = "SynapRecorder.app";

export function launchAgentPath(label: string, home: string = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/** True when `pid` is a running Synap Recorder (never signal a pid reused by another program). */
export async function isRecorderProcess(pid: number | undefined): Promise<boolean> {
  if (!pid || pid <= 1) return false;
  try {
    const { stdout } = await run("/bin/ps", ["-p", String(pid), "-o", "comm="], { timeoutMs: 5_000 });
    return stdout.trim().endsWith("/SynapRecorder") || stdout.trim() === "SynapRecorder";
  } catch (err) {
    // ps exits 1 when the pid does not exist.
    if (/ps failed/.test((err as Error).message)) return false;
    throw err;
  }
}
