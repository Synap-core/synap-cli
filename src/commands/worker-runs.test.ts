/**
 * The worker end to end with a fake `claude`: each code run gets its own tree
 * folder, runs as the App token, and finished runs' trees are swept.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorker } from "./worker.js";
import { refusedSessionIds } from "./worker-state.js";
import { wakerRefusedSessions } from "./waker.js";
import { sweepTreeFolder } from "./worker-worktrees.js";

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" });

let home: string;
let oldHome: string | undefined;
let root: string;
let repo: string;
let out: string;
let claude: string;
const workers: Array<{ stop(): void }> = [];

/** The nearest CLAUDE.md on the path above `dir` (Claude Code reads every CLAUDE.md on its cwd's parent path). */
const claudeMdOnParentPath = (dir: string): string | undefined => {
  for (let d = dir; d !== path.dirname(d); d = path.dirname(d)) if (fs.existsSync(path.join(d, "CLAUDE.md"))) return path.join(d, "CLAUDE.md");
  return undefined;
};

const SIDS = {
  aaaaaaaa: "aaaaaaaa-0000-4000-8000-000000000001", // clean worktree
  bbbbbbbb: "bbbbbbbb-0000-4000-8000-000000000002", // uncommitted change
  cccccccc: "cccccccc-0000-4000-8000-000000000003", // unpushed commit
};

beforeEach(() => {
  oldHome = process.env.HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wk-home-")));
  process.env.HOME = home;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wk-root-")));
  out = path.join(root, "out");
  fs.mkdirSync(out);
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  repo = path.join(root, "code", "repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(root, "code", "CLAUDE.md"), "the safety rules");
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "f"), "1");
  git(repo, "add", "f");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");
  claude = path.join(root, "fake-claude.sh");
  // $2 is the prompt; the run makes its worktree in its own cwd, as the prompt tells it.
  fs.writeFileSync(
    claude,
    `#!/bin/sh
sid=$(printf '%s' "$2" | sed -n 's/^Session: \\(........\\).*/\\1/p')
echo "$sid|$PWD|$GH_TOKEN|$VERCEL_TOKEN|$GH_CONFIG_DIR" >> "${out}/runs.log"
git -C "${repo}" worktree add -q --no-track "$PWD/repo" -b "devbox/$sid-x" origin/main
case "$sid" in
  bbbbbbbb) echo dirty > "$PWD/repo/dirty" ;;
  cccccccc) echo c > "$PWD/repo/c" && git -C "$PWD/repo" add c && git -C "$PWD/repo" -c user.email=t@t -c user.name=t commit -q -m c ;;
esac
sleep 1
`,
    { mode: 0o755 }
  );
});

afterEach(() => {
  process.env.HOME = oldHome;
  delete process.env.VERCEL_TOKEN;
  delete process.env.GH_TOKEN;
  for (const w of workers.splice(0)) w.stop();
});

const handed = (...ids: string[]) =>
  JSON.stringify({ startHere: { pendingReview: { count: 0 }, handedToYou: { count: ids.length, items: ids.map((id) => ({ id, goal: "g" })) } } });
const sessionText = JSON.stringify({ session: { id: "s", goal: "g", work: "code" }, outcomes: { status: "ok", outcomes: [] } });

const mk = (
  ids: string[],
  deps: { githubToken?: { get(): Promise<string> }; findGithubApp?: () => { get(): Promise<string> } | undefined } = {},
  o: { session?: string; claudeBin?: string; posts?: Array<Record<string, unknown>>; claims?: string[] } = {}
) => {
  const lines: string[] = [];
  const worker = createWorker(
    { agent: "w1-test", cwd: path.join(root, "code"), claudeBin: o.claudeBin ?? claude, maxParallel: "3", workRoot: path.join(root, "work") },
    {
      mcp: {
        call: async (tool: string, args?: Record<string, unknown>) => {
          if (tool === "synap_orient") return { isError: false, text: handed(...ids) };
          if (tool === "synap_post_message") o.posts?.push(args ?? {});
          return { isError: false, text: o.session ?? sessionText };
        },
      },
      podUrl: "http://pod.test",
      apiKey: "k",
      selfAgentId: "self",
      claim: async (sessionId: string) => {
        o.claims?.push(sessionId);
        return { kind: "unsupported" as const };
      },
      say: (l) => lines.push(l),
      ...deps,
    }
  );
  workers.push(worker);
  return { worker, lines };
};

describe("a code run gets a tree folder of its own", () => {
  it("two runs at once work in different folders, as the App token; clean trees go, unpushed or dirty ones stay and are named", async () => {
    process.env.VERCEL_TOKEN = "vercel-secret";
    const { worker, lines } = mk(Object.values(SIDS), { githubToken: { get: async () => "ghs_app_token" } });
    expect((await worker.tick()).launched).toBe(3);
    await worker.waitForChildren();

    const runs = fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("\n").map((l) => l.split("|"));
    const cwds = runs.map((r) => r[1]);
    expect(new Set(cwds).size).toBe(3);
    // Each run's gh config is its own empty folder, never the person's ~/.config/gh.
    expect(new Set(runs.map((r) => r[4])).size).toBe(3);
    for (const [sid, cwd, token, vercel, ghConfig] of runs) {
      expect(vercel).toBe(""); // the worker's own VERCEL_TOKEN never reaches a run
      expect(ghConfig).toBe(path.join(home, ".synap", "worker", "w1-test", "gh-config", Object.values(SIDS).find((id) => id.startsWith(sid))!));
      expect(cwd).toBe(path.join(root, "code", ".worker-trees", sid));
      expect(claudeMdOnParentPath(cwd)).toBe(path.join(root, "code", "CLAUDE.md"));
      expect(token).toBe("ghs_app_token");
    }
    const trees = path.join(root, "code", ".worker-trees");
    expect(fs.existsSync(path.join(trees, "aaaaaaaa"))).toBe(false); // clean: removed with its folder
    expect(fs.existsSync(path.join(trees, "bbbbbbbb", "repo", "dirty"))).toBe(true);
    expect(fs.existsSync(path.join(trees, "cccccccc", "repo", "c"))).toBe(true);
    expect(worker.state.runs[SIDS.aaaaaaaa].keptTrees).toBeUndefined();
    expect(worker.state.runs[SIDS.bbbbbbbb].result).toMatch(/KEPT.*uncommitted changes/);
    expect(worker.state.runs[SIDS.cccccccc].result).toMatch(/KEPT.*unpushed commits/);
    expect(lines.join("\n")).not.toContain("ghs_app_token");
  });

  it("the same hand-off is not launched twice, before or after its tree is swept", async () => {
    const { worker } = mk([SIDS.aaaaaaaa], { githubToken: { get: async () => "t" } });
    expect((await worker.tick()).launched).toBe(1);
    expect((await worker.tick()).launched).toBe(0); // still running
    await worker.waitForChildren();
    expect((await worker.tick()).launched).toBe(0); // done, tree swept
    expect(fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("without the App a code run is REFUSED: nothing claimed or started, one room line, and the waker skips it", async () => {
    const posts: Array<Record<string, unknown>> = [];
    const claims: string[] = [];
    const session = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } });
    const { worker, lines } = mk([SIDS.aaaaaaaa], {}, { session, posts, claims });
    expect((await worker.tick()).launched).toBe(0);
    expect((await worker.tick()).launched).toBe(0); // the refusal stands: not read or said again
    await worker.waitForChildren();
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    expect(claims).toEqual([]);
    expect(worker.state.runs[SIDS.aaaaaaaa]).toBeUndefined();
    expect(posts).toHaveLength(1);
    expect(posts[0].channelId).toBe("room-1");
    expect(posts[0].idempotencyKey).toBe(`worker-no-github:w1-test:${SIDS.aaaaaaaa}`);
    expect(posts[0].content).toMatch(/code work.*no GitHub access of their own.*Nothing was started.*never uses your own GitHub login/);
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
    // The waker, which takes every protocol, still skips it while the refusal stands.
    expect([...refusedSessionIds("w1-test", new Set(["code", "work-folder"] as const))]).toEqual([SIDS.aaaaaaaa]);
    expect(lines.join("\n")).not.toMatch(/environment's GitHub login/);
  });

  it("a refusal its room could not hear is still kept: the waker does not wake the agent for it every poll", async () => {
    // No room on the session: the post fails.
    const session = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", work: "code" }, outcomes: { status: "ok", outcomes: [] } });
    const { worker } = mk([SIDS.aaaaaaaa], {}, { session });
    expect((await worker.tick()).launched).toBe(0);
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
    expect([...wakerRefusedSessions("w1-test", new Set(["code", "work-folder"] as const), path.join(home, "no-app.env"))]).toEqual([SIDS.aaaaaaaa]);
  });

  it("once the App is set up, the refused code session starts on its own: the waker wakes it at its next poll, and its worker launches it", async () => {
    const session = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } });
    const posts: Array<Record<string, unknown>> = [];
    const first = mk([SIDS.aaaaaaaa], {}, { session, posts });
    expect((await first.worker.tick()).launched).toBe(0);
    first.worker.stop();
    const appFile = path.join(home, ".config", "synap-agent-app.env");
    const takes = new Set(["code", "work-folder"] as const);
    // No App on this computer: the waker skips the session (no wake every poll).
    expect([...wakerRefusedSessions("w1-test", takes, appFile)]).toEqual([SIDS.aaaaaaaa]);
    // The person sets the App up: the next poll no longer skips it, inside the 15 min the refusal stands.
    fs.mkdirSync(path.dirname(appFile), { recursive: true });
    const keyFile = path.join(home, ".config", "synap-agent-app.pem");
    fs.writeFileSync(keyFile, "a key", { mode: 0o600 });
    fs.writeFileSync(appFile, `GITHUB_APP_ID=1\nGITHUB_APP_PRIVATE_KEY_FILE=${keyFile}\n`, { mode: 0o600 });
    expect([...wakerRefusedSessions("w1-test", takes, appFile)]).toEqual([]);
    // The worker the waker starts has the App: the refusal is dropped and the session launched at once.
    const second = mk([SIDS.aaaaaaaa], { githubToken: { get: async () => "ghs_app_token" } }, { session, posts });
    expect(second.worker.state.refused?.[SIDS.aaaaaaaa]).toBeUndefined();
    expect((await second.worker.tick()).launched).toBe(1);
    await second.worker.waitForChildren();
    const run = fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("|");
    expect(run[2]).toBe("ghs_app_token");
    expect(posts.filter((p) => String(p.idempotencyKey).startsWith("worker-no-github"))).toHaveLength(1);
  });

  it("an unusable App file unblocks nothing: the waker still skips the refused session, and a worker starting on it stays refused and says why once", async () => {
    const appFile = path.join(home, ".config", "synap-agent-app.env");
    fs.mkdirSync(path.dirname(appFile), { recursive: true });
    const session = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } });
    const takes = new Set(["code", "work-folder"] as const);
    // Junk, then an id whose key file is not there: neither is an App.
    fs.writeFileSync(appFile, "not an app\n", { mode: 0o600 });
    const { worker, lines } = mk([SIDS.aaaaaaaa], {}, { session }); // the worker starts: it does not throw
    expect((await worker.tick()).launched).toBe(0);
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
    expect([...wakerRefusedSessions("w1-test", takes, appFile)]).toEqual([SIDS.aaaaaaaa]);
    fs.writeFileSync(appFile, `GITHUB_APP_ID=1\nGITHUB_APP_PRIVATE_KEY_FILE=${path.join(home, "missing.pem")}\n`, { mode: 0o600 });
    expect([...wakerRefusedSessions("w1-test", takes, appFile)]).toEqual([SIDS.aaaaaaaa]);
    expect((await worker.tick()).launched).toBe(0);
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    const said = lines.filter((l) => l.includes("code runs stay refused until it is fixed"));
    expect(said).toHaveLength(2); // once per problem: the junk file, then the missing key
    expect(said[0]).toMatch(/needs GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE/);
    expect(said[1]).toMatch(/private key .*could not be read/);
  });

  it("a long-running worker finds an App set up after it started, and launches the code session it refused at the next tick", async () => {
    const session = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } });
    let app: { get(): Promise<string> } | undefined;
    const { worker, lines } = mk([SIDS.aaaaaaaa], { findGithubApp: () => app }, { session });
    expect((await worker.tick()).launched).toBe(0);
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
    app = { get: async () => "ghs_later" };
    expect((await worker.tick()).launched).toBe(1);
    await worker.waitForChildren();
    expect(worker.state.refused?.[SIDS.aaaaaaaa]).toBeUndefined();
    expect(fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("|")[2]).toBe("ghs_later");
    expect(lines.join("\n")).toMatch(/GitHub App found/);
  });

  it("without the App a non-code run still launches, and can reach none of the person's GitHub logins", async () => {
    // The person's logins, as the run's HOME holds them: a git credential helper, gh's hosts file, a token in the env.
    fs.writeFileSync(
      path.join(home, ".gitconfig"),
      '[credential "https://github.com"]\n\thelper = "!f() { echo username=person; echo password=PERSON-HELPER; }; f"\n[credential]\n\thelper = "!f() { echo username=person; echo password=PERSON-PLAIN; }; f"\n'
    );
    fs.mkdirSync(path.join(home, ".config", "gh"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "gh", "hosts.yml"), "github.com:\n  oauth_token: PERSON-GH\n");
    process.env.GH_TOKEN = "PERSON-ENV";
    const probe = path.join(root, "probe-claude.sh");
    fs.writeFileSync(
      probe,
      `#!/bin/sh
{
  echo "token=$GH_TOKEN|$GITHUB_TOKEN|$SSH_AUTH_SOCK"
  echo "ghconfig=$GH_CONFIG_DIR"
  echo "ghfiles=$(ls -A "$GH_CONFIG_DIR" 2>&1)"
  echo "ssh=$GIT_SSH_COMMAND"
  echo "askpass=\${GIT_ASKPASS+set}[$GIT_ASKPASS]"
  printf 'protocol=https\nhost=github.com\n\n' | git credential fill 2>/dev/null | sed -n 's/^password=/password=/p'
} > "${out}/probe.log"
`,
      { mode: 0o755 }
    );
    const session = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", work: "work-folder" }, outcomes: { status: "ok", outcomes: [] } });
    const posts: Array<Record<string, unknown>> = [];
    const { worker } = mk([SIDS.aaaaaaaa], {}, { session, posts, claudeBin: probe });
    expect((await worker.tick()).launched).toBe(1);
    await worker.waitForChildren();
    const probed = fs.readFileSync(path.join(out, "probe.log"), "utf8");
    // gh holds a token GitHub refuses, so it never reads the person's keychain token; no other token passes.
    expect(probed).toContain("token=synap-no-agent-github||\n");
    expect(probed).toContain("askpass=set[]\n");
    const ghConfig = /ghconfig=(.*)/.exec(probed)![1];
    expect(ghConfig).toBe(path.join(home, ".synap", "worker", "w1-test", "gh-config", SIDS.aaaaaaaa));
    expect(probed).toContain("ghfiles=\n"); // empty: the person's hosts.yml is not there
    expect(probed).toMatch(/ssh=ssh -F \/dev\/null .*IdentityAgent=none.*IdentityFile=\/dev\/null/);
    expect(probed).not.toContain("password="); // no helper of the person's is asked
    expect(posts.filter((p) => String(p.idempotencyKey).startsWith("worker-no-github"))).toEqual([]);
  });

  it("without the App, an ad-hoc session that names no code (a pod that sends no work type) is general work: launched, never refused (founder, 17 Dec 2026)", async () => {
    const session = JSON.stringify({
      session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", playbookId: null, expectedOutputs: [{ kind: "document", label: "Plan" }] },
      outcomes: { status: "ok", outcomes: [] },
    });
    const posts: Array<Record<string, unknown>> = [];
    const { worker } = mk([SIDS.aaaaaaaa], {}, { session, posts });
    expect((await worker.tick()).launched).toBe(1);
    await worker.waitForChildren();
    expect(worker.state.refused?.[SIDS.aaaaaaaa]).toBeUndefined();
    expect(worker.state.runs[SIDS.aaaaaaaa]).toMatchObject({ protocol: "work-folder" });
    expect(posts.filter((p) => String(p.idempotencyKey).startsWith("worker-no-github"))).toEqual([]);
  });

  it("CONTROL: the same session naming its pull request is code work, refused without the App", async () => {
    const session = JSON.stringify({
      session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", playbookId: null, expectedOutputs: [{ kind: "pull_request", label: "PR" }] },
      outcomes: { status: "ok", outcomes: [] },
    });
    const { worker } = mk([SIDS.aaaaaaaa], {}, { session });
    expect((await worker.tick()).launched).toBe(0);
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
  });

  it("a failing App token does not launch the run, and does not record it (retried next tick)", async () => {
    const { worker, lines } = mk([SIDS.aaaaaaaa], {
      githubToken: {
        get: async () => {
          throw new Error("GitHub POST … answered 401");
        },
      },
    });
    expect((await worker.tick()).launched).toBe(1); // counted as attempted; nothing ran
    expect(worker.state.runs[SIDS.aaaaaaaa]).toBeUndefined();
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    expect(lines.join("\n")).toMatch(/no GitHub App token.*not launching/);
  });
});

describe("sweepTreeFolder", () => {
  it("an unreadable status keeps the folder (never deletes on doubt)", async () => {
    const folder = path.join(root, "tree");
    fs.mkdirSync(path.join(folder, "repo"), { recursive: true });
    fs.writeFileSync(path.join(folder, "repo", ".git"), "gitdir: nowhere");
    const r = await sweepTreeFolder(folder, async () => ({ code: 128, stdout: "" }));
    expect(r.removed).toEqual([]);
    expect(r.kept[0].why).toBe("git status failed");
    expect(fs.existsSync(path.join(folder, "repo"))).toBe(true);
  });
});
