/**
 * The role a session was handed in, end to end through the worker (backend
 * #1987): orient's `handedToYou` names it, the launched run's kickoff prompt
 * carries it ONCE after the protocol, and it changes nothing else in the run's
 * argv (tools, permissions, MCP config). A role the pod could not read is said
 * once in the room and the run goes on without it. With a fake `claude` and a
 * stubbed pod.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import { createWorker, ROLE_BEGIN, ROLE_CLOSE, ROLE_END } from "./worker.js";

const S = "bbbbbbbb-0000-4000-8000-000000000002";

let home: string;
let oldHome: string | undefined;
let root: string;
let out: string;
const workers: Array<{ stop(): void }> = [];

beforeEach(() => {
  oldHome = process.env.HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wr-home-")));
  process.env.HOME = home;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wr-root-")));
  out = path.join(root, "out");
  fs.mkdirSync(out);
});

afterEach(() => {
  process.env.HOME = oldHome;
  for (const w of workers.splice(0)) w.stop();
});

/** A `claude` that writes its argv (NUL-separated) to `out/argv-<agent>`, then ends with a verdict. */
const fakeClaude = () => {
  const bin = path.join(root, "fake-claude.sh");
  fs.writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\0' "$@" > "${out}/argv.tmp" && mv "${out}/argv.tmp" "${out}/argv-$SYNAP_TEST_AGENT"
echo '{"type":"system","subtype":"init","session_id":"cc-1"}'
echo '{"type":"result","subtype":"success","result":"WORKER-RESULT: done — ok"}'
`,
    { mode: 0o755 }
  );
  return bin;
};

/** A pod whose orient hands S, in `state.handed` (the block as backend #1987 serves it; it may change between ticks). */
function pod(handed: Record<string, unknown>) {
  const posts: Array<Record<string, unknown>> = [];
  const state = { handed };
  const mcp: McpCallClient = {
    async call(tool, args = {}) {
      if (tool === "synap_orient") return { isError: false, text: JSON.stringify({ startHere: { handedToYou: state.handed } }) };
      if (tool === "synap_get_session") {
        return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } }) };
      }
      if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: [] }) };
      if (tool === "synap_post_message") posts.push(args);
      return { isError: false, text: "{}" };
    },
  };
  return { mcp, posts, state };
}

/** A worker for `agent` on pod `p`. */
function workerFor(agent: string, p: ReturnType<typeof pod>) {
  process.env.SYNAP_TEST_AGENT = agent;
  const worker = createWorker(
    { agent, cwd: root, claudeBin: fakeClaude(), protocols: "code,work-folder", workRoot: path.join(root, "work") },
    {
      mcp: p.mcp,
      podUrl: "https://pod.example",
      apiKey: "k",
      selfAgentId: "self",
      claim: async () => ({ kind: "claimed", epoch: 1 }),
      githubPass: () => ({ get: async () => "ghs_app" }),
      say: () => {},
    }
  );
  workers.push(worker);
  return worker;
}

const argvFile = (agent: string) => path.join(out, `argv-${agent}`);

/** The argv the run of `agent` was launched with, once it started. */
async function launchedArgv(agent: string) {
  const file = argvFile(agent);
  const t0 = Date.now();
  while (!fs.existsSync(file)) {
    if (Date.now() - t0 > 5_000) throw new Error("the run never started");
    await new Promise((r) => setTimeout(r, 25));
  }
  const argv = fs.readFileSync(file, "utf8").split("\0").slice(0, -1);
  return { argv, prompt: argv[argv.indexOf("-p") + 1] };
}

/** One tick of a worker for `agent`; resolves to the argv its run was launched with. */
async function launchOnce(agent: string, handed: Record<string, unknown>) {
  const p = pod(handed);
  const worker = workerFor(agent, p);
  await worker.tick();
  const run = await launchedArgv(agent);
  // A second tick: the run is the worker's own now, nothing launches or is said again.
  await worker.tick();
  return { ...run, posts: p.posts };
}

/** The argv with what differs between any two launches (the prompt, the run's own ids and paths) masked. */
const masked = (argv: string[]) =>
  argv.map((a, i) => {
    const flag = argv[i - 1];
    if (flag === "-p") return "<prompt>";
    if (flag === "--session-id" || flag === "--mcp-config") return `<${flag}>`;
    return a;
  });

const words = { instructions: "Review only.", skills: ["system/synap/review"], available: true };
const unread = { count: 1, items: [{ id: S, goal: "g", role: { slug: "reviewer", status: "unavailable" } }], roles: {} };
const read = { count: 1, items: [{ id: S, goal: "g", role: { slug: "reviewer", label: "Reviewer" } }], roles: { reviewer: words } };

describe("the worker launches a run in the role it was handed", () => {
  it("the kickoff prompt carries the role once, after the protocol, and ends on the closing line; the argv is otherwise the one a run with no role gets", async () => {
    const withRole = await launchOnce("role-yes", read);
    const noRole = await launchOnce("role-no", { count: 1, items: [{ id: S, goal: "g" }] });

    expect(withRole.prompt.split(ROLE_BEGIN)).toHaveLength(2);
    expect(withRole.prompt.indexOf(ROLE_BEGIN)).toBeGreaterThan(withRole.prompt.indexOf("7. End your final message"));
    expect(withRole.prompt.slice(withRole.prompt.indexOf(ROLE_BEGIN), withRole.prompt.indexOf(ROLE_END))).toContain("Review only.");
    expect(withRole.prompt).toContain('synap_load_skill {ref: "system/synap/review"}');
    expect(withRole.prompt.endsWith(`\n${ROLE_CLOSE}`)).toBe(true);
    expect(noRole.prompt).not.toContain(ROLE_BEGIN);
    expect(noRole.prompt).not.toContain(ROLE_CLOSE);
    // The role never widens (or touches) the run: same tools, permissions and MCP flags.
    expect(masked(withRole.argv).map((a) => a.replace(/role-yes/g, "<agent>"))).toEqual(
      masked(noRole.argv).map((a) => a.replace(/role-no/g, "<agent>"))
    );
    expect(withRole.argv).not.toContain("--dangerously-skip-permissions");
    expect(withRole.posts.filter((m) => String(m.content).includes("Reviewer"))).toEqual([]);
  });

  it("a role the pod could not read: the launch waits ONE tick, then runs without it, said ONCE in the room", async () => {
    const p = pod(unread);
    const w = workerFor("role-unread", p);
    await w.tick();
    // The first tick waits for the role: nothing launched, nothing said, the wait kept across processes.
    expect(w.state.runs[S]).toBeUndefined();
    expect(fs.existsSync(argvFile("role-unread"))).toBe(false);
    expect(w.state.roleDeferred).toEqual({ [S]: "reviewer" });
    expect(p.posts).toEqual([]);
    await w.tick();
    const run = await launchedArgv("role-unread");
    await w.tick();
    expect(run.prompt).not.toContain(ROLE_BEGIN);
    const said = p.posts.filter((m) => String(m.content).includes("could not be read"));
    expect(said).toHaveLength(1);
    expect(said[0].content).toBe('The role "reviewer" this work was handed in could not be read: this run goes on without its instructions.');
    expect(said[0].channelId).toBe("room-1");
    expect(String(said[0].idempotencyKey)).toMatch(/^synap-cli:handed-role-unread:/);
    expect(w.state.roleDeferred ?? {}).toEqual({});
  });

  it("a role read on the tick after a failed read: the run starts IN it, and nothing is said", async () => {
    const p = pod(unread);
    const w = workerFor("role-late", p);
    await w.tick();
    expect(fs.existsSync(argvFile("role-late"))).toBe(false);
    p.state.handed = read;
    await w.tick();
    const run = await launchedArgv("role-late");
    expect(run.prompt).toContain(ROLE_BEGIN);
    expect(run.prompt).toContain("Review only.");
    expect(p.posts.filter((m) => String(m.content).includes("could not be read"))).toEqual([]);
  });

  it("a role the person can no longer wear does not wait: the first tick runs without it", async () => {
    const p = pod({
      count: 1,
      items: [{ id: S, goal: "g", role: { slug: "reviewer", label: "Reviewer" } }],
      roles: { reviewer: { instructions: null, skills: [], available: false } },
    });
    const w = workerFor("role-gone", p);
    await w.tick();
    const run = await launchedArgv("role-gone");
    expect(run.prompt).not.toContain(ROLE_BEGIN);
    expect(p.posts.filter((m) => String(m.content).includes("can no longer be worn"))).toHaveLength(1);
  });
});
