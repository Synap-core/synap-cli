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
import { createWorker, ROLE_BEGIN, ROLE_END } from "./worker.js";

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

/** A pod whose orient hands S, in `handed` (the block as backend #1987 serves it). */
function pod(handed: Record<string, unknown>) {
  const posts: Array<Record<string, unknown>> = [];
  const mcp: McpCallClient = {
    async call(tool, args = {}) {
      if (tool === "synap_orient") return { isError: false, text: JSON.stringify({ startHere: { handedToYou: handed } }) };
      if (tool === "synap_get_session") {
        return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1" }, outcomes: { status: "ok", outcomes: [] } }) };
      }
      if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: [] }) };
      if (tool === "synap_post_message") posts.push(args);
      return { isError: false, text: "{}" };
    },
  };
  return { mcp, posts };
}

/** One tick of a worker for `agent`; resolves to the argv its run was launched with. */
async function launchOnce(agent: string, handed: Record<string, unknown>) {
  const p = pod(handed);
  process.env.SYNAP_TEST_AGENT = agent;
  const worker = createWorker(
    { agent, cwd: root, claudeBin: fakeClaude(), protocols: "code,work-folder", workRoot: path.join(root, "work") },
    {
      mcp: p.mcp,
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
  const file = path.join(out, `argv-${agent}`);
  const t0 = Date.now();
  while (!fs.existsSync(file)) {
    if (Date.now() - t0 > 5_000) throw new Error("the run never started");
    await new Promise((r) => setTimeout(r, 25));
  }
  // A second tick: the run is the worker's own now, nothing launches or is said again.
  await worker.tick();
  const argv = fs.readFileSync(file, "utf8").split("\0").slice(0, -1);
  return { argv, prompt: argv[argv.indexOf("-p") + 1], posts: p.posts };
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

describe("the worker launches a run in the role it was handed", () => {
  it("the kickoff prompt carries the role once, after the protocol; the argv is otherwise the one a run with no role gets", async () => {
    const withRole = await launchOnce("role-yes", {
      count: 1,
      items: [{ id: S, goal: "g", role: { slug: "reviewer", label: "Reviewer" } }],
      roles: { reviewer: words },
    });
    const noRole = await launchOnce("role-no", { count: 1, items: [{ id: S, goal: "g" }] });

    expect(withRole.prompt.split(ROLE_BEGIN)).toHaveLength(2);
    expect(withRole.prompt.indexOf(ROLE_BEGIN)).toBeGreaterThan(withRole.prompt.indexOf("7. End your final message"));
    expect(withRole.prompt.slice(withRole.prompt.indexOf(ROLE_BEGIN), withRole.prompt.indexOf(ROLE_END))).toContain("Review only.");
    expect(withRole.prompt).toContain('synap_load_skill {ref: "system/synap/review"}');
    expect(noRole.prompt).not.toContain(ROLE_BEGIN);
    // The role never widens (or touches) the run: same tools, permissions and MCP flags.
    expect(masked(withRole.argv).map((a) => a.replace(/role-yes/g, "<agent>"))).toEqual(
      masked(noRole.argv).map((a) => a.replace(/role-no/g, "<agent>"))
    );
    expect(withRole.argv).not.toContain("--dangerously-skip-permissions");
    expect(withRole.posts.filter((m) => String(m.content).includes("Reviewer"))).toEqual([]);
  });

  it("a role the pod could not read: said ONCE in the room, and the run goes on with no role block", async () => {
    const run = await launchOnce("role-unread", {
      count: 1,
      items: [{ id: S, goal: "g", role: { slug: "reviewer", status: "unavailable" } }],
      roles: {},
    });
    expect(run.prompt).not.toContain(ROLE_BEGIN);
    const said = run.posts.filter((m) => String(m.content).includes("could not be read"));
    expect(said).toHaveLength(1);
    expect(said[0].content).toBe('The role "reviewer" this work was handed in could not be read: this run goes on without its instructions.');
    expect(said[0].channelId).toBe("room-1");
    expect(String(said[0].idempotencyKey)).toMatch(/^synap-cli:handed-role-unread:/);
  });
});
