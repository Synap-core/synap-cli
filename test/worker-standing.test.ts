/**
 * The pod's standing rules in a worker run's kickoff prompt (K2 W4): where the
 * block sits, what gives way when the prompt is too long, and that a failed
 * read leaves the prompt as it was. The launch cases drive `createWorker` with
 * a fake `claude` and a stubbed pod MCP.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  argvWeight,
  buildWorkerPrompt,
  buildWorkFolderPrompt,
  createWorker,
  parseStanding,
  PROMPT_ARGV_MAX,
  ROLE_BEGIN,
  standingPointerLine,
  type StandingRules,
} from "../src/commands/worker.js";
import type { McpCallClient } from "../src/lib/mcp-call.js";

const SID = "33333333-3333-4333-8333-333333333333";
const RULES = "## STANDING RULES — the user's own rules, always in effect\n- Write in French.";
const standing: StandingRules = { text: RULES, everyTurnSkills: [{ name: "Tone", ref: "rules/tone" }], rulesLeftOut: 0 };
const role = { slug: "writer", label: "Writer", instructions: "Write short.", skills: [] };

const base = { sessionId: SID, goal: "fix the bug", agentName: "a", mcpServer: "synap-worker" };
const builders = {
  code: (p: { standing?: StandingRules; role?: typeof role }) => buildWorkerPrompt({ ...base, cwd: "/repo", ...p }),
  "work-folder": (p: { standing?: StandingRules; role?: typeof role }) => buildWorkFolderPrompt({ ...base, workDir: "/w", ...p }),
};

describe.each(Object.entries(builders))("the %s kickoff prompt", (_name, build) => {
  it("carries the standing rules after the protocol and before the role", () => {
    const prompt = build({ standing, role });
    const protocol = prompt.indexOf("7. End your final message");
    const rules = prompt.indexOf(RULES);
    expect(protocol).toBeGreaterThan(-1);
    expect(rules).toBeGreaterThan(protocol);
    expect(prompt.indexOf(ROLE_BEGIN)).toBeGreaterThan(rules);
    expect(prompt).toContain('synap_load_skill {ref: "rules/tone"}');
  });

  it("drops rules that would pass the budget for one line naming the tool, and keeps the protocol and role", () => {
    const long = { ...standing, text: `${RULES}\n${"x".repeat(PROMPT_ARGV_MAX)}` };
    const prompt = build({ standing: long, role });
    expect(prompt).not.toContain(RULES);
    expect(prompt).toContain(standingPointerLine(SID));
    expect(prompt).toContain("Read `synap_standing`");
    expect(prompt).toContain("7. End your final message");
    expect(prompt).toContain("Write short.");
    expect(argvWeight(prompt)).toBeLessThanOrEqual(PROMPT_ARGV_MAX);
  });
});

describe("parseStanding", () => {
  it("throws on a reply that is not an answer, and is null when there is nothing to hand", () => {
    expect(() => parseStanding(JSON.stringify({ standing: { status: "unavailable", why: "grant" } }))).toThrow("grant");
    expect(() => parseStanding(JSON.stringify({ error: "Focus session x not found." }))).toThrow("not found");
    expect(parseStanding(JSON.stringify({ standing: null }))).toBeNull();
    expect(parseStanding(JSON.stringify({ standing: { status: "served", text: "", everyTurnSkills: [] } }))).toBeNull();
  });
});

const FAKE = `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.SYNAP_FAKE_CLAUDE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", session_id: "c2c2c2c2-0000-4000-8000-000000000002" });
out({ type: "result", subtype: "success", is_error: false, result: "WORKER-RESULT: done — ok" });
`;

describe("a launched run", () => {
  let tmp: string;
  let fakeLog: string;
  let fakeClaude: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "worker-standing-"));
    fakeLog = path.join(tmp, "fake-claude.log");
    fakeClaude = path.join(tmp, "fake-claude.cjs");
    fs.writeFileSync(fakeClaude, FAKE, { mode: 0o755 });
    fs.rmSync(path.join(os.homedir(), ".synap"), { recursive: true, force: true });
    vi.stubEnv("SYNAP_FAKE_CLAUDE_LOG", fakeLog);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Launch one handed session and return the prompt it got and the standing reads made. */
  async function launch(agent: string, reply: () => { isError: boolean; text: string }) {
    const reads: unknown[] = [];
    const mcp: McpCallClient = {
      async call(tool, args = {}) {
        if (tool === "synap_orient") {
          return { isError: false, text: JSON.stringify({ handedToYou: { count: 1, items: [{ id: SID, goal: "fix the bug" }] } }) };
        }
        if (tool === "synap_get_session") {
          return { isError: false, text: JSON.stringify({ session: { id: SID, work: "code", channelId: "room" }, outcomes: { status: "ok", outcomes: [] } }) };
        }
        if (tool === "synap_standing") {
          reads.push(args);
          return reply();
        }
        return { isError: false, text: "{}" };
      },
    };
    const w = createWorker(
      { agent, claudeBin: fakeClaude, cwd: tmp, workRoot: path.join(tmp, "work") },
      { mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => ({ get: async () => "ghs_test" }), say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    const argv = JSON.parse(fs.readFileSync(fakeLog, "utf8").trim().split("\n")[0]) as string[];
    return { prompt: argv[1], reads };
  }

  it("reads the session's standing rules once and puts them in the prompt", async () => {
    const { prompt, reads } = await launch("standing1", () => ({
      isError: false,
      text: JSON.stringify({ standing: { status: "served", version: "v1", text: RULES, rules: [], everyTurnSkills: [] } }),
    }));
    expect(reads).toEqual([{ sessionId: SID }]);
    expect(prompt).toContain(RULES);
  });

  it("starts with the prompt as it was when the read fails", async () => {
    const { prompt, reads } = await launch("standing2", () => ({ isError: true, text: "Unknown tool synap_standing" }));
    expect(reads).toHaveLength(1);
    expect(prompt).toContain(`Session: ${SID}`);
    expect(prompt).not.toMatch(/standing rules/i);
    expect(prompt.endsWith("WORKER-RESULT: done | blocked | failed — <one sentence>.")).toBe(true);
  });
});
