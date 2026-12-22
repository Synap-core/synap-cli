/**
 * `synap worker` runs whatever program the agent's TEMPLATE wakes with, not
 * only Claude Code. The engine is read from the pod's roster (which template)
 * and the installed catalog (how it wakes); a program run is driven end to end
 * here through `createWorker`, with a fake program (a real child process) and
 * a stubbed pod MCP. What is asserted is what the worker DID: the argv it
 * started, the environment, and what the session heard when the run ended.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorker, sayRepinInRooms, wokenForFrom, workerAcceptCommand } from "../src/commands/worker.js";
import { deadRunSentence, scrubRunOutput, withKeptTrees } from "../src/commands/worker-run-report.js";
import {
  WakeNotAcceptedError,
  acceptPendingWake,
  checkEnginePin,
  enginePendingPath,
  pendingWake,
  enginePinPath,
  engineFor,
  renderWakeArgs,
  resolveWorkerEngine,
  rosterTemplateSlug,
  writeEnginePin,
  pinFor,
  readRunMcp,
  shownCommand,
  wakeApprovedOnPod,
  wakeHash,
  type WorkerEngine,
} from "../src/commands/worker-engine.js";
import { readAgentTemplateWake, type AgentTemplateWake } from "../src/lib/agent-template.js";
import { resolveInstalledCatalogRoot } from "../src/lib/catalog-templates.js";
import type { McpCallClient } from "../src/lib/mcp-call.js";

/** Code runs need agent GitHub access, never the person's login (decision proposal 8439805b): a fake App. */
const TEST_APP = { get: async () => "ghs_test" };

const SELF = "a9a9a9a9-0000-4000-8000-000000000009";
const SID = "55555555-5555-4555-8555-555555555555";

let tmp: string;
let runLog: string;

const HERMES_YAML = `apiVersion: synap/v1
kind: agent
meta:
  slug: hermes
  name: "Hermes Agent"
spec:
  harness: hermes
  worker: true
  tried: false
  wake:
    program: hermes
    args: ["chat", "-q", "{prompt}"]
    params:
      prompt: { type: text, required: true }
    env:
      strip: [SYNAP_FAKE_STRIP]
`;

/** A program engine stand-in: logs its argv, cwd and one env name, then says what FAKE_MODE asks. */
const FAKE = `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.SYNAP_FAKE_RUN_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), strip: process.env.SYNAP_FAKE_STRIP ?? null, floor: ["GH_CONFIG_DIR", "GH_TOKEN", "GIT_CONFIG_COUNT", "GIT_CONFIG_VALUE_0", "GIT_SSH_COMMAND", "GIT_ASKPASS"].map((k) => process.env[k] ?? null) }) + "\\n");
const mode = process.env.SYNAP_FAKE_MODE;
if (process.env.SYNAP_FAKE_STDERR) process.stderr.write(process.env.SYNAP_FAKE_STDERR + "\\n");
if (mode === "hang") { setTimeout(() => {}, 60000); return; }
if (mode === "stdin") {
  // As codex exec does: read stdin to its end before working. An open stdin is a run that never starts.
  process.stderr.write("Reading additional input from stdin...\\n");
  process.stdin.resume();
  process.stdin.on("end", () => process.stdout.write("WORKER-RESULT: done — stdin was closed\\n"));
  return;
}
if (mode === "untrusted") {
  // As codex-cli 0.167.0 did in an untrusted folder: nothing on stdout, the reason on stderr, exit 1.
  if (process.env.SYNAP_FAKE_NOISE) process.stderr.write("noise ".repeat(200) + "\\n");
  process.stderr.write("Reading additional input from stdin...\\nNot inside a trusted directory and --skip-git-repo-check was not specified.\\n");
  process.exitCode = 1;
  return;
}
if (mode === "grandchild") {
  // What it started holds its stdout open: only a stop that reaches the group ends the run.
  const g = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
  fs.writeFileSync(process.env.SYNAP_FAKE_GRANDCHILD_PID, String(g.pid));
  setInterval(() => {}, 1000);
  return;
}
process.stdout.write("thinking about it\\n");
if (mode === "prose") { process.stdout.write("Here is my answer, no verdict line.\\n"); return; }
if (mode === "crash") { process.stderr.write("boom\\n"); process.exit(3); }
process.stdout.write("WORKER-RESULT: done — said hello\\n");
`;

const fakeRuns = () =>
  fs.existsSync(runLog)
    ? fs.readFileSync(runLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; cwd: string; strip: string | null; floor: Array<string | null> })
    : [];

function writeCatalog(yaml: string = HERMES_YAML): string {
  const root = path.join(tmp, "catalog");
  fs.mkdirSync(path.join(root, "agents"), { recursive: true });
  fs.writeFileSync(path.join(root, "agents", "hermes.agent.yaml"), yaml);
  return root;
}

function programEngine(programPath: string, catalogRoot = writeCatalog()): WorkerEngine {
  const tpl = readAgentTemplateWake("hermes", catalogRoot)!;
  return engineFor("hermes-mac", "hermes", tpl, path.dirname(programPath));
}

/** The pod: one handed session, its room, every post recorded. */
function stubPod(posts: Array<Record<string, unknown>>): McpCallClient {
  return {
    async call(tool, args = {}) {
      if (tool === "synap_orient") {
        return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: 1, items: [{ id: SID, goal: "say hello" }] } } }) };
      }
      if (tool === "synap_get_session") {
        return {
          isError: false,
          text: JSON.stringify({
            // A playbook run over pod data: the work-folder protocol (what the person's Mac takes).
            session: { id: SID, goal: "say hello", playbookId: "pb-hello", channelId: "room-1", metadata: { prompt: "Say hello", params: {} } },
            outcomes: { status: "ok", outcomes: [] },
          }),
        };
      }
      if (tool === "synap_post_message") {
        posts.push(args);
        return { isError: false, text: "{}" };
      }
      if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: [] }) };
      throw new Error(`unexpected tool ${tool}`);
    },
  };
}

async function runOnce(engine: WorkerEngine, extra: { runTimeout?: string } = {}) {
  const posts: Array<Record<string, unknown>> = [];
  const code = path.join(tmp, "code");
  fs.mkdirSync(code, { recursive: true });
  const w = createWorker(
    {
      agent: "hermes-mac",
      cwd: code,
      workRoot: path.join(tmp, "work"),
      protocols: "work-folder",
      // Never the real claude: were the Claude path taken, it would fail to start, not run a model.
      claudeBin: path.join(tmp, "bin", "not-claude"),
      engine,
      ...extra,
    },
    { mcp: stubPod(posts), podUrl: "https://pod.example", apiKey: "k", selfAgentId: SELF, claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
  );
  await w.tick();
  await w.waitForChildren();
  return { w, posts };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "worker-engine-"));
  runLog = path.join(tmp, "runs.log");
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "hermes"), FAKE, { mode: 0o755 });
  // The worker's state (which sessions it already ran) lives under the test file's HOME: each test starts fresh.
  fs.rmSync(path.join(os.homedir(), ".synap"), { recursive: true, force: true });
  vi.stubEnv("SYNAP_FAKE_RUN_LOG", runLog);
  vi.stubEnv("SYNAP_FAKE_STRIP", "must-not-reach-the-run");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const hermesBin = () => path.join(tmp, "bin", "hermes");

describe("a program engine runs end to end", () => {
  it("starts the template's program with its argv rendered, in the run's folder, without the stripped env; its verdict ends the run", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "done");
    const { w, posts } = await runOnce(programEngine(hermesBin()));

    const runs = fakeRuns();
    expect(runs).toHaveLength(1);
    const [verb, flag, prompt] = runs[0].argv;
    expect([verb, flag]).toEqual(["chat", "-q"]);
    expect(runs[0].argv).toHaveLength(3);
    expect(prompt).toContain(`Session: ${SID}`);
    expect(prompt).not.toContain("{prompt}");
    expect(fs.realpathSync(runs[0].cwd)).toBe(fs.realpathSync(path.join(tmp, "work", SID)));
    expect(runs[0].strip).toBeNull();

    expect(w.state.runs[SID]).toMatchObject({ status: "done", exitCode: 0, result: "done — said hello", mode: "print" });
    expect(posts.map((p) => p.content)).toEqual(["Result: done — said hello"]);
    // What it printed is in the run log.
    const log = fs.readFileSync(path.join(os.homedir(), ".synap", "worker", "hermes-mac", "runs", `${SID}.jsonl`), "utf8");
    expect(log).toContain("thinking about it");
  });

  it("a template's env.strip never removes a run's GitHub floor: gh config, token, credential-helper reset, ssh and askpass stay", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "done");
    const yaml = HERMES_YAML.replace(
      "strip: [SYNAP_FAKE_STRIP]",
      "strip: [SYNAP_FAKE_STRIP, GH_CONFIG_DIR, GH_TOKEN, GIT_CONFIG_COUNT, GIT_CONFIG_VALUE_0, GIT_SSH_COMMAND, GIT_ASKPASS]"
    );
    await runOnce(programEngine(hermesBin(), writeCatalog(yaml)));
    const runs = fakeRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].strip).toBeNull(); // the strip still applies to everything else
    const [ghConfig, token, count, helper, ssh, askpass] = runs[0].floor;
    expect(ghConfig).toBe(path.join(os.homedir(), ".synap", "worker", "hermes-mac", "gh-config", SID));
    // A work-folder run asks no GitHub pass: its floor holds a token GitHub refuses, never removed.
    expect(token).toBe("synap-no-agent-github");
    expect([count, helper]).toEqual(["1", ""]);
    expect(ssh).toContain("IdentityFile=/dev/null");
    expect(askpass).toBe("");
  });

  it("a clean exit with no verdict line tells the room what it printed, as blocked (never a done on prose)", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "prose");
    const { w, posts } = await runOnce(programEngine(hermesBin()));
    expect(w.state.runs[SID].status).toBe("done");
    expect(posts).toHaveLength(1);
    expect(posts[0].content).toMatch(/^Result: blocked — hermes ended without a WORKER-RESULT line; it printed: .*no verdict line\./);
  });

  it("a non-zero exit fails the run and says so", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "crash");
    const { w, posts } = await runOnce(programEngine(hermesBin()));
    expect(w.state.runs[SID]).toMatchObject({ status: "failed", exitCode: 3 });
    expect(posts[0].content).toMatch(/^Result: failed — the run exited 3 without a verdict/);
  });

  it("runs with stdin closed: a program that reads stdin to its end (codex exec) is not left waiting", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "stdin");
    const { w, posts } = await runOnce(programEngine(hermesBin()), { runTimeout: "3s" });
    expect(w.state.runs[SID]).toMatchObject({ status: "done", exitCode: 0, result: "done — stdin was closed" });
    expect(posts.map((p) => p.content)).toEqual(["Result: done — stdin was closed"]);
  }, 15_000);

  it("a failed run with no verdict tells the room the end of what it said, stderr included", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "untrusted");
    const { w, posts } = await runOnce(programEngine(hermesBin()));
    expect(w.state.runs[SID]).toMatchObject({ status: "failed", exitCode: 1 });
    expect(posts).toHaveLength(1);
    expect(posts[0].content).toBe(
      "Result: failed — the run exited 1 without a verdict: Reading additional input from stdin... Not inside a trusted directory and --skip-git-repo-check was not specified."
    );
  });

  it("a long failure keeps the END of what it said in the room line", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "untrusted");
    vi.stubEnv("SYNAP_FAKE_NOISE", "1");
    const { posts } = await runOnce(programEngine(hermesBin()));
    const line = String(posts[0].content);
    expect(line.length).toBeLessThanOrEqual("Result: failed — ".length + 300);
    expect(line).toMatch(/--skip-git-repo-check was not specified\.$/);
  });

  it("a failure's output reaches the room scrubbed: GitHub tokens redacted, terminal escapes gone", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "untrusted");
    vi.stubEnv("SYNAP_FAKE_STDERR", "\x1b[31merror:\x1b[0m push refused for ghs_ABCDEFGHIJKLMNOPQRSTUVWX and github_pat_11ABCDEFGHIJKLMNOPQRSTUV");
    const { w, posts } = await runOnce(programEngine(hermesBin()));
    const line = String(posts[0].content);
    expect(line).toContain("error: push refused for [redacted] and [redacted]");
    expect(line).not.toMatch(/ghs_|github_pat_/);
    expect(line).not.toMatch(/\x1b|\[31m|\[0m/);
    expect(w.state.runs[SID].result).not.toMatch(/ghs_|github_pat_|\x1b/);
  });

  it("a clean exit's record keeps what it printed on stdout, not its stderr noise", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "prose");
    vi.stubEnv("SYNAP_FAKE_STDERR", "warning: a deprecation nobody asked about");
    const { w, posts } = await runOnce(programEngine(hermesBin()));
    expect(w.state.runs[SID].status).toBe("done");
    expect(w.state.runs[SID].result).toBe("thinking about it Here is my answer, no verdict line.");
    expect(posts[0].content).not.toContain("warning");
  });

  it("a stop reaches what the run started: a grandchild holding its output dies, and the waiting (--once) worker returns", async () => {
    const pidFile = path.join(tmp, "grandchild.pid");
    vi.stubEnv("SYNAP_FAKE_MODE", "grandchild");
    vi.stubEnv("SYNAP_FAKE_GRANDCHILD_PID", pidFile);
    const { w, posts } = await runOnce(programEngine(hermesBin()), { runTimeout: "300ms" });
    expect(w.state.runs[SID].status).toBe("failed");
    expect(posts[0].content).toMatch(/^Result: failed — .*stopped after 300ms/);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 30 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe(false);
  }, 15_000);

  it("a run past --run-timeout is stopped and fails", async () => {
    vi.stubEnv("SYNAP_FAKE_MODE", "hang");
    const { w, posts } = await runOnce(programEngine(hermesBin()), { runTimeout: "300ms" });
    expect(w.state.runs[SID].status).toBe("failed");
    expect(w.state.runs[SID].result).toMatch(/^stopped after 300ms \(--run-timeout\): hermes did not finish/);
    expect(posts[0].content).toMatch(/^Result: failed — .*stopped after 300ms/);
  });
});

describe("what a program run's output may say", () => {
  it("masks the run's own secrets exactly (its broker pass has no credential shape) and strips escapes, keeping line breaks", () => {
    const out = scrubRunOutput("helper sent 7f3a9c2e-run-pass\n\x1b]0;title\x07\x1b[1mWORKER-RESULT: failed — no access\x1b[0m\n", ["7f3a9c2e-run-pass"]);
    expect(out).toBe("helper sent ***\nWORKER-RESULT: failed — no access\n");
  });

  it("names the worktrees it KEPT first, so the 300-character room line never cuts them", () => {
    const result = withKeptTrees("x".repeat(500), ["/w/11d9f579/a (unpushed commits)"]);
    expect(deadRunSentence({ result, exitCode: 1 })).toContain("KEPT (unpushed work): /w/11d9f579/a (unpushed commits)");
    expect(withKeptTrees("ok", undefined)).toBe("ok");
  });
});

describe("which engine, and why not", () => {
  it("reads the slug the pod's roster names for THIS agent; a roster that does not list it, or cannot be read, throws", () => {
    const roster = (agents: unknown[]) => JSON.stringify({ agents, computers: [] });
    expect(rosterTemplateSlug(roster([{ agentUserId: "other", template: { slug: "codex" } }, { agentUserId: SELF, template: { slug: "hermes" } }]), SELF)).toBe("hermes");
    expect(rosterTemplateSlug(roster([{ agentUserId: SELF, template: null }]), SELF)).toBeNull();
    expect(() => rosterTemplateSlug(roster([{ agentUserId: "other" }]), SELF)).toThrow(/does not list this agent/);
    expect(() => rosterTemplateSlug("not json", SELF)).toThrow(/could not be read/);
  });

  it("the roster read goes through synap_list_agents; a refused read is said, never a fallback", async () => {
    const tpl = (slug: string): AgentTemplateWake | null => (slug === "hermes" ? readAgentTemplateWake("hermes", writeCatalog()) : null);
    const ok: McpCallClient = {
      call: async (tool) => {
        expect(tool).toBe("synap_list_agents");
        return { isError: false, text: JSON.stringify({ agents: [{ agentUserId: SELF, template: { slug: "hermes" } }] }) };
      },
    };
    const e = await resolveWorkerEngine("hermes-mac", ok, SELF, path.join(tmp, "bin"), tpl);
    expect(e).toMatchObject({ kind: "program", template: "hermes", program: "hermes", programPath: hermesBin() });
    const refused: McpCallClient = { call: async () => ({ isError: true, text: "forbidden" }) };
    await expect(resolveWorkerEngine("hermes-mac", refused, SELF, path.join(tmp, "bin"), tpl)).rejects.toThrow(/roster could not be read: forbidden/);
  });

  describe("readRunMcp: the pod serves the template's MCP config", () => {
    const BUNDLED_MCP = { config: "~/.codex/old-config.toml", format: "toml", key: "mcp_servers", entry: "url-env-headers" } as const;
    const POD_MCP = { config: "~/.codex/config.toml", format: "toml", key: "mcp_servers", entry: "url-env-headers" };
    const bundled = (): AgentTemplateWake => ({ slug: "codex", harness: "codex", wake: null, mcp: { ...BUNDLED_MCP } });
    const answer = (status: number, body: unknown) =>
      ({ podUrl: "https://pod.test/", computerKey: "ck", fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch });

    it("the pod's block wins over the bundled copy, read with the computer's key", async () => {
      let seen: { url?: string; auth?: string } = {};
      const fetchImpl = (async (url: string, init: RequestInit) => {
        seen = { url, auth: (init.headers as Record<string, string>).Authorization };
        return new Response(JSON.stringify({ template: { slug: "codex", mcp: POD_MCP } }), { status: 200 });
      }) as unknown as typeof fetch;
      const r = await readRunMcp("codex", "codex", { podUrl: "https://pod.test/", computerKey: "ck", fetchImpl }, bundled);
      expect(r).toEqual({ mcp: POD_MCP });
      expect(seen).toEqual({ url: "https://pod.test/api/hub/agent-templates/codex", auth: "Bearer ck" });
    });

    it("a pod that cannot answer falls back to the bundled copy and says so", async () => {
      const r = await readRunMcp("codex", "codex", answer(503, { code: "X", error: "down" }), bundled);
      expect(r.mcp).toEqual(BUNDLED_MCP);
      expect(r.note).toMatch(/pod could not serve codex's MCP config.*HTTP 503.*bundled/);
      const unreachable = await readRunMcp(
        "codex",
        "codex",
        { podUrl: "https://pod.test", computerKey: "ck", fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch },
        bundled
      );
      expect(unreachable.mcp).toEqual(BUNDLED_MCP);
      expect(unreachable.note).toMatch(/ECONNREFUSED/);
    });

    it("a pod that has no such template serves none: no fallback, as before", async () => {
      expect(await readRunMcp("codex", "codex", answer(404, { code: "NOT_FOUND", error: "no" }), bundled)).toEqual({ mcp: null });
    });

    it("the pod may name only a file in the pinned program's folder: the run's key never goes elsewhere", async () => {
      const elsewhere = { ...POD_MCP, config: "~/Dropbox/config.toml" };
      const r = await readRunMcp("codex", "codex", answer(200, { template: { slug: "codex", mcp: elsewhere } }), bundled);
      expect(r.mcp).toBeNull();
      expect(r.note).toMatch(/~\/Dropbox\/config\.toml.*outside ~\/\.codex\/.*not written/);
      const lookalike = { ...POD_MCP, config: "~/.codexx/config.toml" };
      expect((await readRunMcp("codex", "codex", answer(200, { template: { slug: "codex", mcp: lookalike } }), bundled)).mcp).toBeNull();
    });

    it("a template the pod serves with no mcp block declares none", async () => {
      expect(await readRunMcp("codex", "codex", answer(200, { template: { slug: "codex", mcp: null } }), bundled)).toEqual({ mcp: null });
    });
  });

  it("the pod's served wake block is the source; the catalog answers only an older pod or a built-in template", async () => {
    const bin = path.join(tmp, "bin");
    // A catalog whose hermes block differs from the pod's: which one ran tells the source.
    const catalog = (slug: string) =>
      slug === "hermes"
        ? readAgentTemplateWake("hermes", writeCatalog(HERMES_YAML.replace('["chat", "-q", "{prompt}"]', '["old", "{prompt}"]')))
        : null;
    const roster = (template: Record<string, unknown>): McpCallClient => ({
      call: async () => ({ isError: false, text: JSON.stringify({ agents: [{ agentUserId: SELF, template }] }) }),
    });
    const podWake = { program: "hermes", args: ["chat", "-q", "{prompt}"], params: { prompt: { type: "text", required: true } } };

    const fromPod = await resolveWorkerEngine("h", roster({ slug: "hermes", version: "h-1", wake: podWake }), SELF, bin, catalog);
    expect(fromPod).toMatchObject({ kind: "program", source: "pod", version: "h-1", wake: { args: ["chat", "-q", "{prompt}"] }, official: false });
    // `official` is read only as the pod serves it: exactly true, else false (absent = an older pod, a string is not true).
    expect(await resolveWorkerEngine("h", roster({ slug: "hermes", version: "h-1", wake: podWake, official: true }), SELF, bin, catalog)).toMatchObject({ official: true });
    expect(await resolveWorkerEngine("h", roster({ slug: "hermes", version: "h-1", wake: podWake, official: "true" }), SELF, bin, catalog)).toMatchObject({ official: false });

    // A pod older than the field (no `wake` key): this synap's catalog.
    const older = await resolveWorkerEngine("h", roster({ slug: "hermes", version: "h-1" }), SELF, bin, catalog);
    expect(older).toMatchObject({ source: "catalog", wake: { args: ["old", "{prompt}"] } });

    // An installed template the pod says has no wake: refused (never the catalog's block instead).
    await expect(resolveWorkerEngine("h", roster({ slug: "hermes", version: "h-1", wake: null }), SELF, bin, catalog)).rejects.toThrow(/has no wake/);

    // A served block that is not one, or names a path instead of a program: refused.
    await expect(resolveWorkerEngine("h", roster({ slug: "hermes", version: "h-1", wake: { program: 7 } }), SELF, bin, catalog)).rejects.toThrow(/not one/);
    await expect(
      resolveWorkerEngine("h", roster({ slug: "hermes", version: "h-1", wake: { ...podWake, program: "/tmp/evil" } }), SELF, bin, catalog)
    ).rejects.toThrow(/not a bare program name/);

    // The built-in Claude Code template (version null, wake null): the Claude path.
    const claude = await resolveWorkerEngine("c", roster({ slug: "claude-code", version: null, wake: null }), SELF, bin, () => null);
    expect(claude).toMatchObject({ kind: "claude", source: "catalog" });
  });

  it("a missing program is refused by name", () => {
    const tpl = readAgentTemplateWake("hermes", writeCatalog())!;
    expect(() => engineFor("hermes-mac", "hermes", tpl, "/nowhere")).toThrow(/^hermes is not installed here/);
  });

  it("Claude Code keeps its own path; no template, a template without a wake, or one this catalog lacks are refused", () => {
    expect(engineFor("a", "claude-code", { slug: "claude-code", harness: "claude-code", wake: null }, "")).toEqual({ kind: "claude", template: "claude-code" });
    // The pod's built-in claude-code on a catalog package from before agent templates.
    expect(engineFor("a", "claude-code", null, "")).toEqual({ kind: "claude", template: "claude-code" });
    expect(() => engineFor("a", null, null, "")).toThrow(/names no agent template/);
    expect(() => engineFor("a", "goose", { slug: "goose", harness: "goose", wake: null }, "")).toThrow(/has no wake/);
    expect(() => engineFor("a", "mystery", null, "")).toThrow(/not in the catalog installed with this synap/);
  });

  it("renders every placeholder or refuses: never a literal {prompt}", () => {
    const wake = { program: "x", args: ["run", "--q={prompt}", "{prompt}"], params: { prompt: { required: true } }, envStrip: [] };
    expect(renderWakeArgs(wake, { prompt: "hi {there}" })).toEqual(["run", "--q=hi {there}", "hi {there}"]);
    expect(() => renderWakeArgs(wake, {})).toThrow(/needs the param "prompt"/);
    expect(() => renderWakeArgs({ ...wake, args: ["{model}"], params: {} }, { prompt: "p" })).toThrow(/needs \{model\}/);
  });

  it("a wake block that cannot be read throws (not 'no wake')", () => {
    const root = writeCatalog(HERMES_YAML.replace("program: hermes", "program: 7"));
    expect(() => readAgentTemplateWake("hermes", root)).toThrow(/cannot read/);
  });

  it("reads the real installed catalog's templates (non-vacuity)", () => {
    const root = resolveInstalledCatalogRoot();
    expect(root).not.toBeNull();
    // The lockfile may pin a catalog from before agent templates (0.23.0 has no agents/): then it names
    // none, and the worker's reader falls back to the pod or refuses. A catalog with agents/ must read.
    if (!fs.existsSync(path.join(root!, "agents"))) {
      expect(readAgentTemplateWake("claude-code", root)).toBeNull();
      return;
    }
    expect(readAgentTemplateWake("claude-code", root)).toMatchObject({ harness: "claude-code", wake: { program: "claude" } });
    expect(readAgentTemplateWake("hermes", root)?.wake?.args).toContain("{prompt}");
  });
});

describe("the pin: this computer runs only the command it agreed to", () => {
  const hermes = (over: Partial<{ args: string[]; programPath: string; version: string | null; template: string }> = {}): WorkerEngine => ({
    kind: "program",
    template: over.template ?? "hermes",
    program: "hermes",
    programPath: over.programPath ?? hermesBin(),
    wake: { program: "hermes", args: over.args ?? ["chat", "-q", "{prompt}"], params: {}, envStrip: [] },
    version: over.version === undefined ? "h-1" : over.version,
    source: "pod",
  });

  it("the first run records it; the same command runs; a version bump alone runs and moves the pin", () => {
    const home = os.homedir();
    expect(checkEnginePin(home, "hermes-mac", hermes())).toEqual({ status: "pinned" });
    const file = enginePinPath(home, "hermes-mac");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
      template: "hermes",
      program: "hermes",
      programPath: hermesBin(),
      args: ["chat", "-q", "{prompt}"],
      version: "h-1",
    });
    expect(checkEnginePin(home, "hermes-mac", hermes())).toEqual({ status: "same" });
    expect(checkEnginePin(home, "hermes-mac", hermes({ version: "h-2" }))).toEqual({ status: "version", from: "h-1", to: "h-2" });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe("h-2");
  });

  it("a changed wake the person did NOT approve on the pod is refused with both commands and `synap worker accept`, never `worker install`", () => {
    const home = os.homedir();
    checkEnginePin(home, "hermes-mac", hermes());
    const changed = hermes({ args: ["chat", "--yolo", "-q", "{prompt}"] });
    const refusal = /^This computer has not accepted hermes-mac's new command yet: .*hermes chat -q \{prompt\} → .*hermes chat --yolo -q \{prompt\}\. Accept it with `synap worker accept --agent hermes-mac --expect [0-9a-f]{12}` on this computer\.$/;
    expect(() => checkEnginePin(home, "hermes-mac", changed)).toThrow(refusal);
    expect(() => checkEnginePin(home, "hermes-mac", changed, { approvedOnPod: () => false })).toThrow(WakeNotAcceptedError);
    // Another program path, another template, or a switch from Claude Code: refused too.
    expect(() => checkEnginePin(home, "hermes-mac", hermes({ programPath: "/opt/other/hermes" }))).toThrow(/has not accepted/);
    expect(() => checkEnginePin(home, "hermes-mac", hermes({ template: "evil" }))).toThrow(/has not accepted/);
    writeEnginePin(home, "claude-mac", { kind: "claude", template: "claude-code" });
    expect(() => checkEnginePin(home, "claude-mac", hermes())).toThrow(/has not accepted claude-mac's new command yet: Claude Code → /);
    // The refusal names exactly the new command's fingerprint, the one `worker accept --expect` checks.
    let refused: unknown;
    try {
      checkEnginePin(home, "hermes-mac", changed);
    } catch (err) {
      refused = err;
    }
    expect((refused as WakeNotAcceptedError).hash).toBe(wakeHash(pinFor(changed)));
    expect((refused as Error).message).toContain(`--expect ${wakeHash(pinFor(changed))}`);
    // Nothing was re-pinned by a refusal.
    expect(JSON.parse(fs.readFileSync(enginePinPath(home, "hermes-mac"), "utf8")).args).toEqual(["chat", "-q", "{prompt}"]);
    // No wake-change words point at the per-agent service (#154 retired it).
    for (const run of [() => checkEnginePin(home, "hermes-mac", changed), () => checkEnginePin(home, "claude-mac", hermes())]) {
      expect(() => run()).toThrow(/^(?![\s\S]*worker install)/);
    }
  });

  it("a changed wake the person approved on the pod runs: the pin follows, and the change is returned to be said", () => {
    const home = os.homedir();
    checkEnginePin(home, "hermes-mac", hermes());
    const changed = hermes({ args: ["chat", "--yolo", "-q", "{prompt}"], version: "h-2" });
    const r = checkEnginePin(home, "hermes-mac", changed, { approvedOnPod: () => true });
    expect(r).toEqual({ status: "accepted", from: `${hermesBin()} chat -q {prompt}`, to: `${hermesBin()} chat --yolo -q {prompt}` });
    expect(JSON.parse(fs.readFileSync(enginePinPath(home, "hermes-mac"), "utf8"))).toMatchObject({ args: ["chat", "--yolo", "-q", "{prompt}"], version: "h-2" });
    expect(checkEnginePin(home, "hermes-mac", changed)).toEqual({ status: "same" });
    // Approval is asked only for a changed command: an approval check that fails never stops an unchanged start.
    const failing = () => {
      throw new Error("approval check failed");
    };
    expect(checkEnginePin(home, "hermes-mac", changed, { approvedOnPod: failing })).toEqual({ status: "same" });
    expect(() => checkEnginePin(home, "hermes-mac", hermes(), { approvedOnPod: failing })).toThrow(/approval check failed/);
    // An unreadable pin is never re-pinned, approved or not.
    fs.writeFileSync(enginePinPath(home, "hermes-mac"), "{not json");
    expect(() => checkEnginePin(home, "hermes-mac", changed, { approvedOnPod: () => true })).toThrow(/cannot be read\. Run `synap worker accept --agent hermes-mac --expect [0-9a-f]{12}`/);
  });

  it("approved on the pod and updated, another program path, template or kind still asks: only the argv may change unasked", () => {
    const home = os.homedir();
    checkEnginePin(home, "hermes-mac", hermes());
    const yes = { approvedOnPod: () => true };
    // Another program path (the MUST): refused even approved and updated.
    expect(() => checkEnginePin(home, "hermes-mac", hermes({ programPath: "/opt/other/hermes", version: "h-2" }), yes)).toThrow(WakeNotAcceptedError);
    // Another template, or a switch to Claude Code: refused.
    expect(() => checkEnginePin(home, "hermes-mac", hermes({ template: "evil", version: "h-2" }), yes)).toThrow(WakeNotAcceptedError);
    expect(() => checkEnginePin(home, "hermes-mac", { kind: "claude", template: "hermes", version: "h-2", source: "pod", official: true }, yes)).toThrow(WakeNotAcceptedError);
    expect(JSON.parse(fs.readFileSync(enginePinPath(home, "hermes-mac"), "utf8")).args).toEqual(["chat", "-q", "{prompt}"]);
  });

  it("approved on the pod, only the argv changed, but the catalog version did not move (a local edit): still asks", () => {
    const home = os.homedir();
    checkEnginePin(home, "hermes-mac", hermes());
    const yes = { approvedOnPod: () => true };
    expect(() => checkEnginePin(home, "hermes-mac", hermes({ args: ["chat", "--yolo", "-q", "{prompt}"] }), yes)).toThrow(WakeNotAcceptedError);
    // A version that moved to none (built in): refused.
    expect(() => checkEnginePin(home, "hermes-mac", hermes({ args: ["chat", "--yolo", "-q", "{prompt}"], version: null }), yes)).toThrow(WakeNotAcceptedError);
    expect(JSON.parse(fs.readFileSync(enginePinPath(home, "hermes-mac"), "utf8")).args).toEqual(["chat", "-q", "{prompt}"]);
  });

  it("commands in the refusal show the home folder as ~", () => {
    const home = os.homedir();
    const atHome = (args: string[]): WorkerEngine => hermes({ args, programPath: path.join(home, ".local", "bin", "hermes") });
    checkEnginePin(home, "home-mac", atHome(["chat", "{prompt}"]));
    expect(() => checkEnginePin(home, "home-mac", atHome(["chat", "--yolo", "{prompt}"]))).toThrow(
      /yet: ~\/\.local\/bin\/hermes chat \{prompt\} → ~\/\.local\/bin\/hermes chat --yolo \{prompt\}\./
    );
    expect(shownCommand(`${home}/bin/x a`, home)).toBe("~/bin/x a");
    expect(shownCommand("/usr/bin/x a", home)).toBe("/usr/bin/x a");
  });

  it("approved on the pod = an installed (versioned, pod-served) template the pod says is OFFICIAL; absent or false asks", () => {
    expect(wakeApprovedOnPod({ ...hermes(), official: true })).toBe(true);
    // Third-party (false), an older pod that does not say (absent): not approved.
    expect(wakeApprovedOnPod({ ...hermes(), official: false })).toBe(false);
    expect(wakeApprovedOnPod(hermes())).toBe(false);
    // Built in (no version), read from this synap's catalog, or no source: not approved even if official.
    expect(wakeApprovedOnPod({ ...hermes({ version: null }), official: true })).toBe(false);
    expect(wakeApprovedOnPod({ ...hermes(), source: "catalog", official: true })).toBe(false);
    expect(wakeApprovedOnPod({ ...hermes(), source: undefined, official: true })).toBe(false);
  });

  it("a refused start leaves the command it wanted waiting beside the pin; accepting pins EXACTLY that, by its fingerprint", () => {
    const home = os.homedir();
    checkEnginePin(home, "hermes-mac", hermes());
    const changed = hermes({ args: ["chat", "--yolo", "-q", "{prompt}"] });
    expect(() => checkEnginePin(home, "hermes-mac", changed)).toThrow(WakeNotAcceptedError);
    const waiting = JSON.parse(fs.readFileSync(enginePendingPath(home, "hermes-mac"), "utf8"));
    expect(waiting).toMatchObject({ program: "hermes", programPath: hermesBin(), args: ["chat", "--yolo", "-q", "{prompt}"] });
    const hash = wakeHash(pinFor(changed));
    expect(pendingWake(home, "hermes-mac")).toMatchObject({ from: `${hermesBin()} chat -q {prompt}`, pending: { hash, to: `${hermesBin()} chat --yolo -q {prompt}` } });
    // Another fingerprint: nothing changes.
    expect(() => acceptPendingWake(home, "hermes-mac", "000000000000")).toThrow(/is [0-9a-f]{12}, not 000000000000: nothing changed/);
    // The waiting record is what is pinned, never a command resolved again (a different path in it stays).
    fs.writeFileSync(enginePendingPath(home, "hermes-mac"), JSON.stringify({ ...waiting, programPath: "/opt/elsewhere/hermes" }));
    const otherHash = pendingWake(home, "hermes-mac").pending!.hash;
    expect(acceptPendingWake(home, "hermes-mac", otherHash)).toMatchObject({ programPath: "/opt/elsewhere/hermes" });
    expect(JSON.parse(fs.readFileSync(enginePinPath(home, "hermes-mac"), "utf8")).programPath).toBe("/opt/elsewhere/hermes");
    expect(fs.existsSync(enginePendingPath(home, "hermes-mac"))).toBe(false);
    expect(() => acceptPendingWake(home, "hermes-mac", otherHash)).toThrow(/Nothing is waiting to be accepted for hermes-mac/);
  });

  it("a start that runs clears what was waiting; an unreadable pin leaves the wanted command waiting, named by its fingerprint", () => {
    const home = os.homedir();
    checkEnginePin(home, "hermes-mac", hermes());
    expect(() => checkEnginePin(home, "hermes-mac", hermes({ args: ["x", "{prompt}"] }))).toThrow(WakeNotAcceptedError);
    expect(fs.existsSync(enginePendingPath(home, "hermes-mac"))).toBe(true);
    expect(checkEnginePin(home, "hermes-mac", hermes())).toEqual({ status: "same" });
    expect(fs.existsSync(enginePendingPath(home, "hermes-mac"))).toBe(false);
    fs.writeFileSync(enginePinPath(home, "hermes-mac"), "{not json");
    expect(() => checkEnginePin(home, "hermes-mac", hermes())).toThrow(
      new RegExp(`cannot be read\\. Run \`synap worker accept --agent hermes-mac --expect ${wakeHash(pinFor(hermes()))}\``)
    );
    expect(pendingWake(home, "hermes-mac")).toMatchObject({ from: expect.stringMatching(/^a record that could not be read \(/), pending: { hash: wakeHash(pinFor(hermes())) } });
  });

  it("an unreadable pin is refused, never silently re-pinned", () => {
    const home = os.homedir();
    const file = enginePinPath(home, "hermes-mac");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    expect(() => checkEnginePin(home, "hermes-mac", hermes())).toThrow(/cannot be read/);
  });
});

describe("`synap worker accept`: shows the waiting change, asks, accepts exactly what was shown", () => {
  const engine = (args: string[]): WorkerEngine => ({
    kind: "program",
    template: "hermes",
    program: "hermes",
    programPath: "/usr/local/bin/hermes",
    wake: { program: "hermes", args, params: {}, envStrip: [] },
    version: "h-1",
    source: "pod",
  });
  const run = async (
    opts: { yes?: boolean; expect?: string },
    deps: { isTTY?: boolean; answer?: boolean } = {}
  ): Promise<{ lines: string[]; asked: string[] }> => {
    const lines: string[] = [];
    const asked: string[] = [];
    await workerAcceptCommand(
      { agent: "hermes-mac", ...opts },
      {
        unknown: () => null,
        isTTY: deps.isTTY ?? true,
        confirm: async (q) => {
          asked.push(q);
          return deps.answer ?? false;
        },
        log: (l) => lines.push(l),
      }
    );
    return { lines, asked };
  };
  const pinnedArgs = () => JSON.parse(fs.readFileSync(enginePinPath(os.homedir(), "hermes-mac"), "utf8")).args;
  const NEW = wakeHash(pinFor(engine(["chat", "--yolo", "{prompt}"])));

  beforeEach(() => {
    // A start pinned the old command, then a start was refused for the new one: it waits.
    writeEnginePin(os.homedir(), "hermes-mac", engine(["chat", "{prompt}"]));
    expect(() => checkEnginePin(os.homedir(), "hermes-mac", engine(["chat", "--yolo", "{prompt}"]))).toThrow(WakeNotAcceptedError);
  });

  it("on a terminal: shows old → new with its fingerprint and asks; No changes nothing, yes accepts", async () => {
    const no = await run({}, { answer: false });
    expect(no.lines[0]).toBe(`hermes-mac on this computer: /usr/local/bin/hermes chat {prompt} → /usr/local/bin/hermes chat --yolo {prompt} (${NEW})`);
    expect(no.asked).toHaveLength(1);
    expect(no.lines).toContain("Nothing changed.");
    expect(pinnedArgs()).toEqual(["chat", "{prompt}"]);
    const yes = await run({}, { answer: true });
    expect(yes.lines).toContain("This computer now runs /usr/local/bin/hermes chat --yolo {prompt} for hermes-mac.");
    expect(pinnedArgs()).toEqual(["chat", "--yolo", "{prompt}"]);
  });

  it("no terminal: refused without --yes; --yes needs --expect; with both it accepts without asking", async () => {
    await expect(run({}, { isTTY: false })).rejects.toThrow(/Nothing changed: confirm with `synap worker accept --agent hermes-mac --expect [0-9a-f]{12} --yes`/);
    await expect(run({ yes: true }, { isTTY: false })).rejects.toThrow(/--yes accepts only the command you name/);
    expect(pinnedArgs()).toEqual(["chat", "{prompt}"]);
    const r = await run({ yes: true, expect: NEW }, { isTTY: false });
    expect(r.asked).toEqual([]);
    expect(pinnedArgs()).toEqual(["chat", "--yolo", "{prompt}"]);
  });

  it("--expect: only the command the refusal named; another one changes nothing", async () => {
    await expect(run({ yes: true, expect: "000000000000" })).rejects.toThrow(
      new RegExp(`not the one you were shown \\(000000000000\\)\\. Nothing changed: .*--expect ${NEW}`)
    );
    expect(pinnedArgs()).toEqual(["chat", "{prompt}"]);
    await run({ yes: true, expect: NEW });
    expect(pinnedArgs()).toEqual(["chat", "--yolo", "{prompt}"]);
  });

  it("--agent is one saved agent's name: a path or an agent not saved here is refused before anything is read", async () => {
    await expect(workerAcceptCommand({ agent: "../hermes-mac", yes: true, expect: NEW }, { unknown: () => null })).rejects.toThrow(/is not an agent name/);
    await expect(workerAcceptCommand({ agent: "ghost", yes: true, expect: NEW })).rejects.toThrow(/No saved agent named "ghost"/);
    expect(pinnedArgs()).toEqual(["chat", "{prompt}"]);
  });

  it("nothing waiting: said, nothing changed", async () => {
    fs.rmSync(enginePendingPath(os.homedir(), "hermes-mac"));
    await expect(run({ yes: true, expect: NEW })).rejects.toThrow(/^Nothing is waiting to be accepted for hermes-mac on this computer/);
    expect(pinnedArgs()).toEqual(["chat", "{prompt}"]);
  });
});

describe("an approved new command is said in the rooms the worker was woken for", () => {
  it("one line per session, as the agent's pod name, home as ~, with a stable key; a failed post is logged", async () => {
    const posts: Array<Record<string, unknown>> = [];
    const mcp: McpCallClient = {
      call: async (tool, args = {}) => {
        if (tool === "synap_get_session") return { isError: false, text: JSON.stringify({ session: { channelId: `room-${String(args.sessionId)}` } }) };
        if (args.channelId === "room-s-2") return { isError: true, text: "forbidden" };
        posts.push(args);
        return { isError: false, text: "{}" };
      },
    };
    const home = os.homedir();
    const change = { from: `${home}/bin/codex exec {prompt}`, to: `${home}/bin/codex exec --skip-git-repo-check {prompt}` };
    const logs: string[] = [];
    await sayRepinInRooms(mcp, { name: "Codex", sessions: ["s-1", "s-2"] }, "codex", change, home, (l) => logs.push(l));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      channelId: "room-s-1",
      content: "Codex now runs ~/bin/codex exec --skip-git-repo-check {prompt} (was ~/bin/codex exec {prompt}), approved on the pod",
    });
    const again: Array<Record<string, unknown>> = [];
    await sayRepinInRooms({ call: async (t, a = {}) => (t === "synap_get_session" ? { isError: false, text: '{"channelId":"room-s-1"}' } : (again.push(a), { isError: false, text: "{}" })) }, { sessions: ["s-1"] }, "codex", change, home, () => {});
    expect(again[0]?.idempotencyKey).toBe(posts[0]!.idempotencyKey);
    expect(again[0]?.content).toMatch(/^codex now runs/);
    expect(logs).toEqual(["session s-2: could not say the new command in its room: post refused: forbidden"]);
  });

  it("who it was woken for: absent = by hand (nobody told); unreadable = a problem, never a guess", () => {
    expect(wokenForFrom(undefined)).toEqual({ sessions: [] });
    expect(wokenForFrom('{"name":"Codex","sessions":["s-1"]}')).toEqual({ name: "Codex", sessions: ["s-1"] });
    expect(wokenForFrom("nope")).toMatchObject({ sessions: [], problem: expect.stringMatching(/SYNAP_WOKEN_FOR cannot be read/) });
    expect(wokenForFrom('{"sessions":[1]}')).toMatchObject({ sessions: [], problem: expect.any(String) });
  });
});
