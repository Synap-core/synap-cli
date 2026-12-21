/**
 * The worker end to end with a fake `claude`: each code run gets its own tree
 * folder, runs on its GitHub pass from the pod, and finished runs' trees are swept.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "./worker.js";
import type { RunClaim } from "./worker-claim.js";
import type { InstallationTokenSource } from "./worker-github-app.js";
import { refusedSessionIds } from "./worker-state.js";
import { REWAKE_MS } from "./worker-timeouts.js";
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
  vi.restoreAllMocks();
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
  deps: { githubPass?: () => InstallationTokenSource; fetchImpl?: typeof fetch; now?: () => number } = {},
  o: {
    session?: string;
    claudeBin?: string;
    posts?: Array<Record<string, unknown>>;
    claims?: string[];
    /** The claim's answer (default: a pod older than the claim). */
    claim?: RunClaim;
    /** Every MCP call, with its headers. */
    calls?: Array<{ tool: string; headers: Record<string, string> }>;
  } = {}
) => {
  const lines: string[] = [];
  const worker = createWorker(
    { agent: "w1-test", cwd: path.join(root, "code"), claudeBin: o.claudeBin ?? claude, maxParallel: "3", workRoot: path.join(root, "work") },
    {
      mcp: {
        call: async (tool: string, args?: Record<string, unknown>, extras?: { headers?: Record<string, string> }) => {
          o.calls?.push({ tool, headers: extras?.headers ?? {} });
          if (tool === "synap_orient") return { isError: false, text: handed(...ids) };
          if (tool === "synap_post_message") o.posts?.push(args ?? {});
          return { isError: false, text: o.session ?? sessionText };
        },
      },
      podUrl: "http://pod.test",
      apiKey: "k",
      selfAgentId: "self",
      claim: async (sessionId: string, proc: string) => {
        o.claims?.push(`${sessionId}|${proc}`);
        return o.claim ?? { kind: "unsupported" as const };
      },
      say: (l) => lines.push(l),
      ...deps,
    }
  );
  workers.push(worker);
  return { worker, lines };
};

describe("a code run gets a tree folder of its own", () => {
  it("two runs at once work in different folders, on their pod pass; clean trees go, unpushed or dirty ones stay and are named", async () => {
    process.env.VERCEL_TOKEN = "vercel-secret";
    const { worker, lines } = mk(Object.values(SIDS), { githubPass: () => ({ get: async () => "ghs_app_token" }) });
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
    // Never in the worker's own environment either.
    expect(Object.values(process.env)).not.toContain("ghs_app_token");
  });

  it("the same hand-off is not launched twice, before or after its tree is swept", async () => {
    const { worker } = mk([SIDS.aaaaaaaa], { githubPass: () => ({ get: async () => "t" }) });
    expect((await worker.tick()).launched).toBe(1);
    expect((await worker.tick()).launched).toBe(0); // still running
    await worker.waitForChildren();
    expect((await worker.tick()).launched).toBe(0); // done, tree swept
    expect(fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  const codeSession = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } });
  /** The pod's github-pass door, answering `answer()` (status, body); every ask is kept. */
  const passDoor = (answer: () => [number, unknown], asked: Array<{ url: string; body: unknown }> = []) =>
    (async (url: string, init: { body: string }) => {
      asked.push({ url, body: JSON.parse(init.body) });
      const [status, body] = answer();
      return { ok: status < 400, status, text: async () => JSON.stringify(body) };
    }) as unknown as typeof fetch;
  const ended = (calls: Array<{ tool: string; headers: Record<string, string> }>) =>
    calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended").map((c) => `${c.tool}|${c.headers["X-Synap-Process"]}`);

  it.each([
    [403, { code: "GITHUB_PUSH_NOT_GRANTED", error: "The person has not allowed agents to push to GitHub." }, "GITHUB_PUSH_NOT_GRANTED", /allow agents to push to your GitHub repositories, in pod admin/],
    [403, { code: "GITHUB_MINT_REFUSED", cpCode: "GITHUB_NOT_CONNECTED", error: "x" }, "GITHUB_MINT_REFUSED, GITHUB_NOT_CONNECTED", /connect your GitHub installation on the Control Plane/],
    // The CP's 503 GITHUB_MINT_DISABLED, as the pod relays it.
    [502, { code: "GITHUB_MINT_REFUSED", cpCode: "GITHUB_MINT_DISABLED", error: "x" }, "GITHUB_MINT_REFUSED, GITHUB_MINT_DISABLED", /switch GitHub token minting on, on the Control Plane/],
    [412, { code: "GITHUB_POD_NOT_ENROLLED", error: "x" }, "GITHUB_POD_NOT_ENROLLED", /enrol this pod/],
    [503, { code: "GITHUB_NO_CONTROL_PLANE", error: "x" }, "GITHUB_NO_CONTROL_PLANE", /connect this pod to a Control Plane/],
  ])("the pod refuses the run's first pass (%i %o): claimed, the claim ended, nothing started, one room line with the code and what the person does; the waker skips it", async (status, body, named, lifts) => {
    const posts: Array<Record<string, unknown>> = [];
    const claims: string[] = [];
    const calls: Array<{ tool: string; headers: Record<string, string> }> = [];
    const asked: Array<{ url: string; body: unknown }> = [];
    const { worker, lines } = mk(
      [SIDS.aaaaaaaa],
      { fetchImpl: passDoor(() => [status, body], asked) },
      { session: codeSession, posts, claims, calls, claim: { kind: "claimed", epoch: 7 } }
    );
    await worker.tick(); // an attempt: the pod refuses after the claim
    expect((await worker.tick()).launched).toBe(0); // the refusal stands: not claimed, asked or said again
    await worker.waitForChildren();
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    expect(worker.state.runs[SIDS.aaaaaaaa]).toBeUndefined();
    // Asked once, for the claim's own process and epoch.
    expect(claims).toHaveLength(1);
    const proc = claims[0].split("|")[1];
    expect(asked).toEqual([{ url: `http://pod.test/api/hub/focus-sessions/${SIDS.aaaaaaaa}/github-pass`, body: { process: proc, epoch: 7 } }]);
    // The claim is ended: its process reported ended, no verdict line.
    expect(ended(calls)).toEqual([`synap_get_session|${proc}`]);
    expect(posts).toHaveLength(1);
    expect(posts[0].channelId).toBe("room-1");
    expect(posts[0].idempotencyKey).toBe(`worker-no-github:w1-test:${SIDS.aaaaaaaa}:${body.code}`);
    expect(posts[0].content).toContain(`no GitHub pass (${named})`);
    expect(posts[0].content).toMatch(lifts);
    expect(posts[0].content).toMatch(/Nothing was started.*never uses your own GitHub login/);
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
    // The waker, which takes every protocol, still skips it while the refusal stands.
    expect([...refusedSessionIds("w1-test", new Set(["code", "work-folder"] as const))]).toEqual([SIDS.aaaaaaaa]);
  });

  it("no App file is read: one on this computer neither gives a run a token nor lifts the pod's refusal", async () => {
    const appFile = path.join(home, ".config", "synap-agent-app.env");
    fs.mkdirSync(path.dirname(appFile), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "synap-agent-app.pem"), "a key", { mode: 0o600 });
    fs.writeFileSync(appFile, `GITHUB_APP_ID=1\nGITHUB_APP_PRIVATE_KEY_FILE=${path.join(home, ".config", "synap-agent-app.pem")}\n`, { mode: 0o600 });
    const read = vi.spyOn(fs, "readFileSync");
    const { worker } = mk(
      [SIDS.aaaaaaaa],
      { fetchImpl: passDoor(() => [403, { code: "GITHUB_PUSH_NOT_GRANTED", error: "x" }]) },
      { session: codeSession, claim: { kind: "claimed", epoch: 1 } }
    );
    await worker.tick(); // an attempt: the pod refuses after the claim
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
    expect(read.mock.calls.map((c) => String(c[0])).filter((f) => f.includes("synap-agent-app"))).toEqual([]);
    expect([...refusedSessionIds("w1-test", new Set(["code", "work-folder"] as const))]).toEqual([SIDS.aaaaaaaa]);
  });

  it("a refusal its room could not hear is still kept: the waker does not wake the agent for it every poll", async () => {
    // No room on the session: the post fails. A pod older than the claim's epoch: no pass (GITHUB_PASS_UNSUPPORTED).
    const session = JSON.stringify({ session: { id: SIDS.aaaaaaaa, goal: "g", work: "code" }, outcomes: { status: "ok", outcomes: [] } });
    const { worker } = mk([SIDS.aaaaaaaa], {}, { session });
    await worker.tick(); // an attempt: the pod refuses after the claim
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
    expect([...refusedSessionIds("w1-test", new Set(["code", "work-folder"] as const))]).toEqual([SIDS.aaaaaaaa]);
  });

  it("a held refusal ends the claim `blocked` with the reason `<CODE>: <message>`; a passing failure sends no verdict", async () => {
    const calls: Array<{ tool: string; headers: Record<string, string> }> = [];
    const held = mk(
      [SIDS.aaaaaaaa],
      { fetchImpl: passDoor(() => [403, { code: "GITHUB_PUSH_NOT_GRANTED", error: "The person has not allowed agents to push." }]) },
      { session: codeSession, calls, claim: { kind: "claimed", epoch: 1 } }
    );
    await held.worker.tick();
    await held.worker.waitForChildren();
    const end = calls.find((c) => c.headers["X-Synap-Runner-State"] === "ended")!;
    expect(end.headers["X-Synap-Run-Verdict"]).toBe("blocked");
    // Percent-encoded on the wire (`encodeRunReason`), `<CODE>: <message>` once decoded.
    const reason = decodeURIComponent(end.headers["X-Synap-Run-Reason"]);
    expect(reason).toMatch(/^GITHUB_PUSH_NOT_GRANTED: .*not allowed agents to push/);
    expect(reason.length).toBeLessThanOrEqual(300);

    // The Control Plane's own code names the refusal when the pod relays one.
    const cpCalls: Array<{ tool: string; headers: Record<string, string> }> = [];
    const cp = mk(
      [SIDS.aaaaaaaa],
      { fetchImpl: passDoor(() => [502, { code: "GITHUB_MINT_REFUSED", cpCode: "GITHUB_MINT_DISABLED", error: "off" }]) },
      { session: codeSession, calls: cpCalls, claim: { kind: "claimed", epoch: 1 } }
    );
    await cp.worker.tick();
    await cp.worker.waitForChildren();
    expect(decodeURIComponent(cpCalls.find((c) => c.headers["X-Synap-Runner-State"] === "ended")!.headers["X-Synap-Run-Reason"]!)).toMatch(/^GITHUB_MINT_DISABLED: /);

    const transientCalls: Array<{ tool: string; headers: Record<string, string> }> = [];
    const transient = mk(
      [SIDS.aaaaaaaa],
      { fetchImpl: passDoor(() => [500, { error: "boom" }]) },
      { session: codeSession, calls: transientCalls, claim: { kind: "claimed", epoch: 1 } }
    );
    await transient.worker.tick();
    await transient.worker.waitForChildren();
    const tEnd = transientCalls.find((c) => c.headers["X-Synap-Runner-State"] === "ended")!;
    expect(tEnd.headers["X-Synap-Run-Verdict"]).toBeUndefined();
    expect(tEnd.headers["X-Synap-Run-Reason"]).toBeUndefined();
    expect(transient.worker.state.refused?.[SIDS.aaaaaaaa]).toBeUndefined();
  });

  it("the same refusal again doubles its hold (15 min, 30, 60...); another code starts over; a granted pass clears it", async () => {
    let t = Date.now();
    let answer: [number, unknown] = [403, { code: "GITHUB_PUSH_NOT_GRANTED", error: "x" }];
    const asked: Array<{ url: string; body: unknown }> = [];
    const { worker } = mk(
      [SIDS.aaaaaaaa],
      { now: () => t, fetchImpl: passDoor(() => answer, asked) },
      { session: codeSession, claim: { kind: "claimed", epoch: 1 } }
    );
    const sid = SIDS.aaaaaaaa;
    await worker.tick();
    await worker.waitForChildren();
    expect(worker.state.refused?.[sid]).toMatchObject({ why: "github", code: "GITHUB_PUSH_NOT_GRANTED", tries: 1 });
    t += REWAKE_MS + 1_000; // the first hold (15 min) lapsed: asked again, refused again
    await worker.tick();
    await worker.waitForChildren();
    expect(asked).toHaveLength(2);
    expect(worker.state.refused?.[sid]?.tries).toBe(2);
    t += REWAKE_MS + 1_000; // 15 min into a 30 min hold: not asked
    await worker.tick();
    await worker.waitForChildren();
    expect(asked).toHaveLength(2);
    expect([...refusedSessionIds("w1-test", new Set(["code", "work-folder"] as const), t)]).toEqual([sid]);
    t += REWAKE_MS; // 30 min since the second refusal: asked again
    answer = [403, { code: "GITHUB_REPOS_NOT_GRANTED", error: "x" }];
    await worker.tick();
    await worker.waitForChildren();
    expect(asked).toHaveLength(3);
    expect(worker.state.refused?.[sid]).toMatchObject({ code: "GITHUB_REPOS_NOT_GRANTED", tries: 1 }); // another code: starts over
    t += REWAKE_MS + 1_000;
    answer = [200, { token: "ghs_x", expiresAt: new Date(t + 3600_000).toISOString() }];
    await worker.tick();
    await worker.waitForChildren();
    await worker.waitForChildren();
    expect(worker.state.refused?.[sid]).toBeUndefined(); // a pass granted clears it
  });

  it("once the refusal lapses, the session is asked again: the person lifted it, so the run starts on its pod pass", async () => {
    let t = Date.now();
    let granted = false;
    const posts: Array<Record<string, unknown>> = [];
    const { worker } = mk(
      [SIDS.aaaaaaaa],
      {
        now: () => t,
        fetchImpl: passDoor(() =>
          granted ? [200, { token: "ghs_from_pod", expiresAt: new Date(t + 3600_000).toISOString() }] : [403, { code: "GITHUB_PUSH_NOT_GRANTED", error: "x" }]
        ),
      },
      { session: codeSession, posts, claim: { kind: "claimed", epoch: 1 } }
    );
    await worker.tick(); // an attempt: the pod refuses after the claim
    granted = true;
    expect((await worker.tick()).launched).toBe(0); // still stands
    t += REWAKE_MS + 1_000;
    expect([...refusedSessionIds("w1-test", new Set(["code", "work-folder"] as const), t)]).toEqual([]); // the waker wakes it
    expect((await worker.tick()).launched).toBe(1);
    await worker.waitForChildren();
    expect(fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("|")[2]).toBe("ghs_from_pod");
    expect(posts.filter((p) => String(p.idempotencyKey).startsWith("worker-no-github"))).toHaveLength(1);
  });

  it("a pass refused for a passing reason (rate limit, a 5xx, the network) ends the claim and starts nothing, with no room line and no refusal; the session is not claimed again before 1 min, then 2 min", async () => {
    let t = Date.now();
    let fails = 2;
    const posts: Array<Record<string, unknown>> = [];
    const claims: string[] = [];
    const calls: Array<{ tool: string; headers: Record<string, string> }> = [];
    const { worker, lines } = mk(
      [SIDS.aaaaaaaa],
      {
        now: () => t,
        fetchImpl: passDoor(() =>
          fails-- > 0 ? [429, { code: "GITHUB_PASS_RATE_LIMITED", error: "x" }] : [200, { token: "ghs_later", expiresAt: new Date(t + 3600_000).toISOString() }]
        ),
      },
      { session: codeSession, posts, calls, claims, claim: { kind: "claimed", epoch: 1 } }
    );
    await worker.tick();
    expect(worker.state.runs[SIDS.aaaaaaaa]).toBeUndefined();
    expect(worker.state.refused?.[SIDS.aaaaaaaa]).toBeUndefined();
    expect(ended(calls)).toHaveLength(1);
    expect(posts).toEqual([]);
    expect(lines.join("\n")).toMatch(/not launched: no GitHub pass .*GITHUB_PASS_RATE_LIMITED.*asked again in 60 s/);
    expect(claims).toHaveLength(1);
    await worker.tick(); // inside the minute: not claimed again
    expect(claims).toHaveLength(1);
    t += 61_000;
    await worker.tick(); // claimed again, fails again: the wait doubles
    expect(claims).toHaveLength(2);
    expect(lines.join("\n")).toMatch(/asked again in 120 s/);
    t += 61_000;
    await worker.tick();
    expect(claims).toHaveLength(2);
    t += 61_000;
    expect((await worker.tick()).launched).toBe(1);
    expect(claims).toHaveLength(3);
    await worker.waitForChildren();
    expect(fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("|")[2]).toBe("ghs_later");
    expect(worker.state.passRetry?.[SIDS.aaaaaaaa]).toBeUndefined(); // a pass given clears the wait
  });

  it("409 RUN_SUPERSEDED on the first pass: another run holds the session; nothing starts, nothing is said in the room or refused", async () => {
    const posts: Array<Record<string, unknown>> = [];
    const { worker, lines } = mk(
      [SIDS.aaaaaaaa],
      { fetchImpl: passDoor(() => [409, { code: "RUN_SUPERSEDED", by: "other:1:1", epoch: 2, message: "This run was replaced." }]) },
      { session: codeSession, posts, claim: { kind: "claimed", epoch: 1 } }
    );
    await worker.tick();
    expect(worker.state.runs[SIDS.aaaaaaaa]).toBeUndefined();
    expect(worker.state.refused?.[SIDS.aaaaaaaa]).toBeUndefined();
    expect(posts).toEqual([]);
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    expect(lines.join("\n")).toMatch(/not launched: another run took this session over/);
  });

  it("a non-code run asks no pass, still launches, and can reach none of the person's GitHub logins", async () => {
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
    const asked: Array<{ url: string; body: unknown }> = [];
    const { worker } = mk([SIDS.aaaaaaaa], { fetchImpl: passDoor(() => [500, null], asked) }, { session, posts, claudeBin: probe, claim: { kind: "claimed", epoch: 1 } });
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
    expect(asked).toEqual([]); // a run with no code work asks no GitHub pass
  });

  it("an ad-hoc session that names no code (a pod that sends no work type) is general work: launched, never refused (founder, 17 Dec 2026)", async () => {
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

  it("CONTROL: the same session naming its pull request is code work, refused when the pod gives no pass", async () => {
    const session = JSON.stringify({
      session: { id: SIDS.aaaaaaaa, goal: "g", channelId: "room-1", playbookId: null, expectedOutputs: [{ kind: "pull_request", label: "PR" }] },
      outcomes: { status: "ok", outcomes: [] },
    });
    const { worker } = mk([SIDS.aaaaaaaa], {}, { session });
    await worker.tick(); // an attempt: the pod refuses after the claim
    expect(worker.state.refused?.[SIDS.aaaaaaaa]?.why).toBe("github");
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
