/**
 * Many programs change ~/.synap/config.json at once and nothing is lost.
 *
 * The defect: every writer read the file, changed it in memory and renamed a
 * new one over it, with no lock. Twenty programs writing at once kept 5 to 7 of
 * their 20 entries, so an agent's key could vanish.
 *
 * Real processes over the throwaway HOME from test/setup/temp-home.ts.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addAgent } from "../src/lib/agents-config.js";
import { addPodProfile, setActiveWorkspaceId, clearActiveWorkspaceId, getActiveWorkspaceId } from "../src/lib/pod.js";
import { updateCliConfig, cliConfigFile } from "../src/lib/cli-config.js";
import { FileBusyError, withFileLock } from "../src/lib/file-lock.js";

const dir = () => path.join(os.homedir(), ".synap");
const lock = () => `${cliConfigFile()}.lock`;
const read = () => JSON.parse(fs.readFileSync(cliConfigFile(), "utf8"));
/** The pid of a process that has already ended. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

beforeEach(() => {
  fs.rmSync(dir(), { recursive: true, force: true });
  fs.mkdirSync(dir(), { recursive: true });
});

/** Start `programs` writers, release them together once all are loaded, wait for all. */
async function writeAtOnce(programs: number, rounds: number): Promise<void> {
  const gate = fs.mkdtempSync(path.join(os.tmpdir(), "synap-gate-"));
  const script = fileURLToPath(new URL("./fixtures/config-writer.ts", import.meta.url));
  let failed = false;
  const writers = Array.from({ length: programs }, (_, id) => {
    const child = spawn(process.execPath, ["--import", "tsx", script, String(id), gate, String(rounds)], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, HOME: os.homedir(), USERPROFILE: os.homedir() },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    return new Promise<void>((resolve, reject) =>
      child.on("close", (code) => {
        if (code === 0) return resolve();
        failed = true;
        reject(new Error(`writer ${id} exited ${code}: ${stderr}`));
      })
    );
  });
  const all = Promise.all(writers);
  while (!failed && fs.readdirSync(gate).length < programs) await new Promise((r) => setTimeout(r, 10));
  fs.writeFileSync(path.join(gate, "go"), "");
  await all;
}

describe("many programs writing config.json", () => {
  it("keeps every pod and key, even with a dead program's lock in the way", async () => {
    fs.writeFileSync(lock(), String(deadPid()));
    await writeAtOnce(20, 5);
    const after = read();
    expect(Object.keys(after.pods)).toHaveLength(100);
    expect(Object.keys(after.agents)).toHaveLength(100);
    expect(Object.keys(after.agentKeysByPod.codex)).toHaveLength(100);
    expect(fs.readdirSync(dir())).toEqual(["config.json"]); // no lock or temp file left
  }, 60_000);
});

describe("the lock", () => {
  it("a dead program's lock is taken over", () => {
    fs.writeFileSync(lock(), String(deadPid()));
    addAgent("a", { podName: "p", apiKey: "k", createdAt: "" });
    expect(read().agents.a.apiKey).toBe("k");
    expect(fs.existsSync(lock())).toBe(false);
  });

  it("a running program's lock is waited for, then refused with nothing written", () => {
    fs.writeFileSync(cliConfigFile(), '{"agents":{}}');
    fs.writeFileSync(lock(), String(process.ppid)); // running, and not us
    let ran = false;
    expect(() => withFileLock(cliConfigFile(), () => (ran = true), { waitMs: 100 })).toThrow(FileBusyError);
    expect(ran).toBe(false);
    expect(fs.readFileSync(lock(), "utf8")).toBe(String(process.ppid));
    expect(fs.readFileSync(cliConfigFile(), "utf8")).toBe('{"agents":{}}');
  });

  it("an unreadable file is left as it is, and the lock is released", () => {
    fs.writeFileSync(cliConfigFile(), "{broken");
    expect(() => updateCliConfig(() => {})).toThrow(/could not be read/);
    expect(fs.readFileSync(cliConfigFile(), "utf8")).toBe("{broken");
    expect(fs.existsSync(lock())).toBe(false);
  });

  it("removing a setting removes it from the file", () => {
    addPodProfile("p", { podUrl: "https://p.example", workspaceId: "own", agentUserId: "", hubApiKey: "k", savedAt: "" });
    setActiveWorkspaceId("chosen");
    clearActiveWorkspaceId();
    expect(read().activeWorkspaceId).toBeUndefined();
    expect(getActiveWorkspaceId()).toBe("own");
  });
});
