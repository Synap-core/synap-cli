/**
 * Trusted folders for headless runs (plan d8d386c6 §3): a Claude run whose
 * folder is not one its person trusts loads only the person's own settings
 * (`--setting-sources user`), never the folder's hooks or `.mcp.json`;
 * `--strict-mcp-config` always; never `--bare` (it drops the subscription
 * login). The waker hands the computer's list to the worker it starts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import { createWaker, TRUSTED_FOLDERS_ENV, workerEnvFromWaker, type WakeList } from "./waker.js";
import { claudeRunArgs, createWorker, insideTrustedFolder, trustedFoldersFrom } from "./worker.js";

/** Code runs need agent GitHub access, never the person's login (decision proposal 8439805b): a fake App. */
const TEST_APP = { get: async () => "ghs_test" };

describe("claudeRunArgs: the one argv builder", () => {
  const base = { prompt: "p", mcpConfigPath: "/m.json", sessionId: "s", allowedTools: ["Read"] };
  for (const mode of ["print", "bg"] as const) {
    it(`${mode}: outside a trusted folder adds --setting-sources user; inside, today's argv; --strict-mcp-config always, --bare never`, () => {
      const inside = claudeRunArgs({ ...base, mode, trusted: true });
      const outside = claudeRunArgs({ ...base, mode, trusted: false });
      expect(inside).not.toContain("--setting-sources");
      const at = outside.indexOf("--setting-sources");
      expect(at).toBeGreaterThan(-1);
      expect(outside[at + 1]).toBe("user");
      expect(outside.filter((a) => a !== "--setting-sources" && a !== "user")).toEqual(inside);
      for (const args of [inside, outside]) {
        expect(args).toContain("--strict-mcp-config");
        expect(args).not.toContain("--bare");
      }
    });
  }
});

describe("insideTrustedFolder", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trust-")));
  const code = path.join(tmp, "code");
  fs.mkdirSync(path.join(code, "repo"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "code-other"));
  fs.symlinkSync(code, path.join(tmp, "link"));

  it("the folder itself and anything under it, even not made yet; never a sibling that shares its name's start, nor a parent", () => {
    expect(insideTrustedFolder(code, [code])).toBe(true);
    expect(insideTrustedFolder(path.join(code, "repo"), [code])).toBe(true);
    expect(insideTrustedFolder(path.join(code, ".worker-trees", "s-1"), [code])).toBe(true);
    expect(insideTrustedFolder(path.join(tmp, "code-other"), [code])).toBe(false);
    expect(insideTrustedFolder(tmp, [code])).toBe(false);
    expect(insideTrustedFolder(code, [])).toBe(false);
  });

  it("a path through a symlink is the folder it points to", () => {
    expect(insideTrustedFolder(path.join(tmp, "link", "repo"), [code])).toBe(true);
    expect(insideTrustedFolder(path.join(code, "repo"), [path.join(tmp, "link")])).toBe(true);
  });
});

describe("trustedFoldersFrom (SYNAP_TRUSTED_FOLDERS)", () => {
  it("absent: none added (the worker trusts its own --cwd and work root); ~ is home; a relative entry is dropped", () => {
    expect(trustedFoldersFrom(undefined, "/h")).toEqual({});
    expect(trustedFoldersFrom(JSON.stringify(["~", "~/code", "/srv/x", "rel/dir"]), "/h")).toEqual({ folders: ["/h", "/h/code", "/srv/x"] });
    expect(trustedFoldersFrom("[]", "/h")).toEqual({ folders: [] });
  });

  it("a value that is not a list of folders adds nothing, and says so", () => {
    for (const bad of ["not json", '"/a"', "[1]"]) {
      const r = trustedFoldersFrom(bad, "/h");
      expect(r.folders).toEqual([]);
      expect(r.problem).toMatch(/only this worker's own folders are trusted/);
    }
  });
});

describe("the worker launches with its trusted folders", () => {
  let home: string;
  let oldHome: string | undefined;
  let root: string;
  const S = "aaaaaaaa-0000-4000-8000-000000000001";

  beforeEach(() => {
    oldHome = process.env.HOME;
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-home-")));
    process.env.HOME = home;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-root-")));
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    delete process.env.SYNAP_TEST_ARGS_OUT;
  });

  /**
   * One tick of a worker over session S (`work`), its argv and folder; the
   * fake claude names its conversation, so a later worker can resume it. The
   * room holds one follow-up from the person, newer than any run here.
   */
  const tick = async (work: "code" | "work-folder", o: { cwd: string; workRoot: string; trustedFolders?: string[] }) => {
    const out = path.join(root, `args-${Math.random().toString(36).slice(2)}`);
    const claude = path.join(root, "fake-claude.sh");
    fs.writeFileSync(claude, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "$SYNAP_TEST_ARGS_OUT"\necho '{"type":"system","subtype":"init","session_id":"cc-1"}'\n`, { mode: 0o755 });
    // A SYNAP_* name: the run's environment is an allowlist (workerEnv).
    process.env.SYNAP_TEST_ARGS_OUT = out;
    const mcp: McpCallClient = {
      call: async (tool) => {
        if (tool === "synap_orient") return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: 1, items: [{ id: S, goal: "g" }] } } }) };
        if (tool === "synap_get_thread_context") {
          return { isError: false, text: JSON.stringify({ messages: [{ id: "m1", content: "go on", timestamp: new Date(Date.now() + 3_600_000).toISOString(), routedTeammateId: "person" }] }) };
        }
        return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "r", work }, outcomes: { status: "ok", outcomes: [] } }) };
      },
    };
    const w = createWorker(
      { agent: "trust-agent", cwd: o.cwd, claudeBin: claude, workRoot: o.workRoot, ...(o.trustedFolders ? { trustedFolders: o.trustedFolders } : {}) },
      { mcp, podUrl: "https://pod.example", apiKey: "k", selfAgentId: "self", claim: async () => ({ kind: "unsupported" as const }), githubPass: () => TEST_APP, say: () => {} }
    );
    await w.tick();
    await w.waitForChildren();
    const [cwd, ...args] = fs.readFileSync(out, "utf8").trim().split("\n");
    return { cwd, args };
  };

  it("the worker's own --cwd and work root are always trusted: a code run (tree under --cwd) and a work-folder run (under the work root) load project settings", async () => {
    const roots = { cwd: path.join(root, "code"), workRoot: path.join(root, "work") };
    fs.mkdirSync(roots.cwd);
    const code = await tick("code", roots);
    expect(code.cwd.startsWith(roots.cwd + path.sep)).toBe(true);
    expect(code.args).not.toContain("--setting-sources");
    expect(code.args).toContain("--strict-mcp-config");
    fs.rmSync(path.join(home, ".synap"), { recursive: true, force: true });
    const work = await tick("work-folder", roots);
    expect(work.cwd.startsWith(roots.workRoot + path.sep)).toBe(true);
    expect(work.args).not.toContain("--setting-sources");
  });

  it("a resume in a folder outside them (the work root moved since) loads only the person's settings, unless the person trusts that folder", async () => {
    const before = path.join(root, "old-work");
    fs.mkdirSync(path.join(root, "code"));
    await tick("work-folder", { cwd: path.join(root, "code"), workRoot: before });
    // The next worker runs with another work root; the follow-up resumes the run in the folder it ran in.
    const moved = { cwd: path.join(root, "code"), workRoot: path.join(root, "new-work") };
    const resumed = await tick("work-folder", moved);
    expect(resumed.cwd.startsWith(before + path.sep)).toBe(true);
    expect(resumed.args).toContain("--resume");
    expect(resumed.args.join(" ")).toContain("--setting-sources user");
    expect(resumed.args).toContain("--strict-mcp-config");
    expect(resumed.args).not.toContain("--bare");
    const trusted = await tick("work-folder", { ...moved, trustedFolders: [before] });
    expect(trusted.args).toContain("--resume");
    expect(trusted.args).not.toContain("--setting-sources");
  });
});

describe("the waker hands the computer's trusted folders to the worker it starts", () => {
  it("as SYNAP_TRUSTED_FOLDERS when the pod said them; never one inherited from the waker's own environment", () => {
    const env = workerEnvFromWaker({ PATH: "/bin", [TRUSTED_FOLDERS_ENV]: '["/stale"]' }, false, ["/srv/code", "~/work"]);
    expect(JSON.parse(env[TRUSTED_FOLDERS_ENV]!)).toEqual(["/srv/code", "~/work"]);
    expect(workerEnvFromWaker({ PATH: "/bin", [TRUSTED_FOLDERS_ENV]: '["/stale"]' }, false)[TRUSTED_FOLDERS_ENV]).toBeUndefined();
    // null = not set on the pod (the worker trusts its own roots); [] = the person adds nothing.
    expect(workerEnvFromWaker({ PATH: "/bin" }, false, null)[TRUSTED_FOLDERS_ENV]).toBeUndefined();
    expect(workerEnvFromWaker({ PATH: "/bin" }, false, [])[TRUSTED_FOLDERS_ENV]).toBe("[]");
  });

  it("the poll's computer.trustedFolders reach startWorker", async () => {
    const list: WakeList = {
      computer: { id: "m-1", name: "Mac", trustedFolders: ["/srv/code"] },
      wakesAgents: true,
      leaseMs: 120_000,
      agents: [{ agentUserId: "a-1", name: "a", sessions: [{ id: "s-1" }] }],
      unreadable: [],
    };
    const started: Array<{ name: string; run?: { trustedFolders?: string[] | null } }> = [];
    const waker = createWaker({
      podUrl: "https://pod",
      computerKey: "k",
      // The pod's long-poll: the same list, and how the wait ended.
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ...list, wait: { status: "changed", nextSince: "2026-12-18T10:00:00.000Z", waitedSeconds: 1 } }), {
          status: 200,
        })) as unknown as typeof fetch,
      saved: () => new Map([["a-1", "a"]]),
      startWorker: (name, run) => (started.push({ name, run }), { done: Promise.resolve(0) }),
      say: () => {},
    });
    await waker.tick();
    // …beside who it was woken for (the worker says an approved new command in those rooms).
    expect(started).toEqual([{ name: "a", run: { trustedFolders: ["/srv/code"], wokenFor: { name: "a", sessions: ["s-1"] } } }]);
  });
});
