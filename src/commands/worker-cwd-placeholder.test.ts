/** A program engine's wake: `{cwd}` is the worker's --cwd (the repos folder), not the run's own folder. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import { createWorker } from "./worker.js";
import type { WorkerEngine } from "./worker-engine.js";

const S = "bbbbbbbb-0000-4000-8000-000000000002";
let home: string;
let oldHome: string | undefined;
let root: string;
const workers: Array<{ stop(): void }> = [];
beforeEach(() => {
  oldHome = process.env.HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wcwd-home-")));
  process.env.HOME = home;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wcwd-root-")));
});
afterEach(() => {
  process.env.HOME = oldHome;
  for (const w of workers.splice(0)) w.stop();
});

const mcp: McpCallClient = {
  async call(tool) {
    if (tool === "synap_orient") {
      return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: 1, countIsLowerBound: false, items: [{ id: S, goal: "g" }] } } }), headers: new Headers() };
    }
    if (tool === "synap_get_session") {
      return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1" }, outcomes: { status: "ok", outcomes: [] } }) };
    }
    if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: [] }) };
    return { isError: false, text: "{}" };
  },
};

describe("a program engine run", () => {
  it("is started with {cwd} = the worker's --cwd, beside {prompt}", async () => {
    const argvFile = path.join(root, "argv");
    const prog = path.join(root, "fake-codex.sh");
    fs.writeFileSync(prog, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${argvFile}.tmp" && mv "${argvFile}.tmp" "${argvFile}"\n`, { mode: 0o755 });
    const engine = {
      kind: "program",
      template: "codex",
      program: "fake-codex.sh",
      programPath: prog,
      wake: { program: "fake-codex.sh", args: ["exec", "--add-dir", "{cwd}", "{prompt}"], params: {}, envStrip: [] },
    } as unknown as WorkerEngine;
    const worker = createWorker(
      { agent: "cwd-test", cwd: root, engine, protocols: "code,work-folder", workRoot: path.join(root, "work") },
      {
        mcp,
        podUrl: "https://pod.example",
        apiKey: "k",
        selfAgentId: "self",
        claim: async () => ({ kind: "claimed", epoch: 1 }),
        githubToken: { get: async () => "ghs_app" },
        say: () => {},
      }
    );
    workers.push(worker);
    await worker.tick();
    await worker.waitForChildren();
    const argv = fs.readFileSync(argvFile, "utf8").split("\n");
    expect(argv.slice(0, 3)).toEqual(["exec", "--add-dir", root]);
  }, 20_000);
});
