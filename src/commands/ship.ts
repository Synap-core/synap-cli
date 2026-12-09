/**
 * `synap ship` — one ship step for an agent (plan e577f49f, slice A4):
 *
 *   1. refuse   a dirty tree, main/master or a detached HEAD, no pod session,
 *               a merge / enqueue / --force / --no-verify / HUSKY=0, a second
 *               PR of one session without Split: + Depends-On:
 *   2. base     follow a squash-merged base: `git rebase --onto origin/main
 *               <old base tip>` and retarget the PR to main
 *   3. push     the branch, once, never to main (the devbox fetches the sha
 *               it gates from GitHub, so the branch goes up before the gate;
 *               a branch with no PR starts no CI), after `pnpm preflight`
 *               when the repo has that script (rule github-ci, Do 6: the
 *               pre-push hook runs it only for a PR already open and ready)
 *   4. gate     the exact sha on the devbox, the smallest standard gate for
 *               what the diff touches, NEG_REF when given; joins a job already
 *               there for that sha; waits for its verdict; INFRA is not red
 *   5. pr       open it (or reuse the open one): `Pod session:`,
 *               `Depends-On:` / `Companion:` / `Split:`, the gate lines quoted
 *   6. ready    only on a green gate: a PR opened after a green gate is opened
 *               ready (no draft run to cancel); an open draft is marked ready
 *               once its running CI finished (draft→ready cancels a running
 *               run: backend ci.yml concurrency)
 *   7. record   the PR as the session's output: the PR output its playbook
 *               declared (completed now), else pr-<repo>-<n> (completed at
 *               the merge, never before: rule work-units)
 *      hold     the session until the PR settles (`to: "settles"`; a pod
 *               without it: `checks_failed`, said)
 *
 * One status line per step; a refusal exits non-zero with its reason.
 * `--dry-run` reads everything and writes nothing: each write is printed as
 * "would …". Ship never merges, enqueues, force-pushes or pushes to main.
 *
 * Every outside call goes through `ShipDeps` so the step order and each
 * refusal are tested with git, gh, ssh and the pod faked (test/ship.test.ts).
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  SHIP_OWNER,
  UUID_RE,
  JOB_NAME_RE,
  branchRefusal,
  findJob,
  forbiddenAsk,
  gateLine,
  gateWordRefusal,
  jobNameFor,
  jobWords,
  negRunOf,
  planGates,
  prBody,
  prFromGhOutput,
  prHoldRef,
  prOutputKey,
  queueCommand,
  recordedOpenPrs,
  redLines,
  redactUrl,
  redsAreMains,
  repoFromRemote,
  runOf,
  secondPrRefusal,
  settlesUnknown,
  verdictLine,
  verdictOf,
  type DevboxRun,
  type DevboxStatus,
  type GateJob,
  type RepoInfo,
  type SessionOutcome,
} from "../lib/ship/plan.js";

export const SHIP_EXIT = { OK: 0, PROBLEM: 1, REFUSED: 2, INFRA: 3, WAITING: 4 } as const;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ShipDeps {
  run(cmd: "git" | "gh" | "ssh" | "pnpm", args: string[], timeoutMs?: number): Promise<RunResult>;
  pod: {
    getSession(id: string): Promise<Record<string, unknown>>;
    patchSession(id: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    completeOutput(id: string, key: string): Promise<Record<string, unknown>>;
  };
  env: Record<string, string | undefined>;
  /** The session this terminal or conversation is bound to (SYNAP_POD_SESSION, the lens). */
  boundSession(): string | undefined;
  sleep(ms: number): Promise<void>;
  now(): number;
  out(line: string): void;
}

export interface ShipOptions {
  session?: string;
  dryRun?: boolean;
  /** The branch this one is stacked on (when no open PR names it). */
  base?: string;
  negRef?: string;
  /** Extra test files to gate (the derived set: tests that reference a changed symbol). */
  test?: string[];
  name?: string;
  title?: string;
  /** The PR body's summary (from --body-file); default: the commit list. */
  summary?: string;
  dependsOn?: string[];
  companion?: string[];
  split?: string;
  /** Keep the PR a draft (a lane waiting for its lead's review). */
  draft?: boolean;
  /** false: queue the gate and exit 4 without waiting (run ship again to read it). */
  wait?: boolean;
  /** false: no `git fetch` (read the origin/* refs as they are). */
  fetch?: boolean;
  host?: string;
  gateTimeoutMs?: number;
  pollMs?: number;
  // Asked for, always refused (with the reason): ship never does these.
  force?: boolean;
  merge?: boolean;
  enqueue?: boolean;
  admin?: boolean;
  noVerify?: boolean;
}

class Stop extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

const firstLine = (s: string, max = 200): string => {
  const l = redactUrl((s.split("\n").find((x) => x.trim()) ?? "").trim());
  return l.length > max ? `${l.slice(0, max - 1)}…` : l || "no output";
};

const errText = (e: unknown): string => String((e as Error)?.message ?? e);

const PENDING_CHECK = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"]);

interface OpenPr {
  number: number;
  url: string;
  isDraft: boolean;
  baseRefName?: string;
  title?: string;
}

/** The run's tools: the options, the deps, and the git / gh / ssh wrappers that turn a failure into a Stop. */
interface Ctx {
  o: ShipOptions;
  d: ShipDeps;
  dry: boolean;
  host: string;
  pollMs: number;
  gateTimeoutMs: number;
  say(step: string, text: string): void;
  would(step: string, text: string): void;
  git(args: string[], what: string): Promise<string>;
  gitOk(args: string[]): Promise<boolean>;
  gh(args: string[], what: string): Promise<string>;
  ghJson<T>(args: string[], what: string): Promise<T>;
  ssh(cmd: string, timeoutMs?: number): Promise<RunResult>;
  readStatus(): Promise<DevboxStatus>;
}

/** What the steps learn and hand on, in step order. */
interface State {
  repo: RepoInfo;
  slug: string;
  branch: string;
  session: string;
  /** A private repo: commits carry the Pod-Session trailer. */
  trailered: boolean;
  /** The sha shipped: HEAD, then HEAD after a base follow. */
  sha: string;
  /** The repo's top-level folder (where `pnpm preflight` runs). */
  top: string;
  /** The branch's open PR when ship started. */
  pr: OpenPr | null;
  /** origin's branch tip ("" when origin has no such branch). */
  remoteSha: string;
  /** origin's branch is in HEAD's history as it was before any base follow. */
  remoteInPre: boolean;
  base: string;
  baseBranch: string;
  rangeBase: string;
  followed: boolean;
  changed: string[];
  pushedNow: boolean;
  gateGreen: boolean;
  /** The gate's lines, quoted in the PR body (filled by the gate). */
  gateLines: string[];
  num: number;
  url: string;
  title: string;
  isDraft: boolean;
}

/** A step's answer: undefined goes on to the next step; a number ends the run with that exit code. */
type Next = number | undefined;

function makeCtx(o: ShipOptions, d: ShipDeps): Ctx {
  const host = o.host ?? "devbox";
  const say = (step: string, text: string) => d.out(`ship ${step}: ${text}`);
  const gh = async (args: string[], what: string): Promise<string> => {
    const r = await d.run("gh", args, 60_000);
    if (r.code !== 0) throw new Stop(SHIP_EXIT.PROBLEM, `${what}: ${firstLine(r.stderr || r.stdout)}`);
    return r.stdout.trim();
  };
  // `--` ends ssh's options: a --host that starts with "-" is a host, never an option.
  const ssh = (cmd: string, timeoutMs = 90_000) =>
    d.run("ssh", ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host, cmd], timeoutMs);
  return {
    o,
    d,
    dry: !!o.dryRun,
    host,
    pollMs: o.pollMs ?? 30_000,
    gateTimeoutMs: o.gateTimeoutMs ?? 90 * 60_000,
    say,
    would: (step, text) => say(step, `would ${text}`),
    git: async (args, what) => {
      const r = await d.run("git", args);
      if (r.code !== 0) throw new Stop(SHIP_EXIT.PROBLEM, `${what}: ${firstLine(r.stderr || r.stdout)}`);
      return r.stdout.trim();
    },
    gitOk: async (args) => (await d.run("git", args)).code === 0,
    gh,
    ghJson: async <T>(args: string[], what: string): Promise<T> => {
      const out = await gh(args, what);
      try {
        return JSON.parse(out || "null") as T;
      } catch {
        throw new Stop(SHIP_EXIT.PROBLEM, `${what}: gh answered no JSON (${firstLine(out)})`);
      }
    },
    ssh,
    /** One read of the status; a failed or garbled read is retried (3 tries, 5 s then 15 s apart), then INFRA. */
    readStatus: async () => {
      let why = "";
      for (const [i, wait] of [0, 5_000, 15_000].entries()) {
        if (wait) await d.sleep(wait);
        const r = await ssh("python3 ~/wt/devbox-status.py --json");
        if (r.code === 0) {
          try {
            return JSON.parse(r.stdout) as DevboxStatus;
          } catch {
            why = "the devbox status is not JSON";
            continue;
          }
        }
        why = `ssh ${host}: ${firstLine(r.stderr || r.stdout)}`;
        if (i < 2) say("gate", `the devbox status did not answer (${why}): trying again`);
      }
      throw new Stop(SHIP_EXIT.INFRA, `could not read the devbox status after 3 tries (${why}): no verdict read, nothing decided`);
    },
  };
}

export async function runShip(o: ShipOptions, d: ShipDeps): Promise<number> {
  const c = makeCtx(o, d);
  try {
    const s = await refuse(c);
    if (typeof s === "number") return s;
    await followBase(c, s);
    await readCommits(c, s);
    await push(c, s);
    await gate(c, s);
    if (s.repo.cls === "private") return land(c, s);
    const opened = await openPr(c, s);
    if (opened !== undefined) return opened;
    await markReady(c, s);
    return await recordAndHold(c, s);
  } catch (e) {
    if (e instanceof Stop) {
      d.out(`ship stop: ${e.message}`);
      return e.code;
    }
    throw e;
  }
}

// ── 1. refuse ────────────────────────────────────────────────────────────
async function refuse(c: Ctx): Promise<State | number> {
  const { o, d, say, git, ghJson } = c;
  const forbidden = forbiddenAsk(o, d.env);
  if (forbidden) throw new Stop(SHIP_EXIT.REFUSED, `refused: ${forbidden}`);
  const topR = await d.run("git", ["rev-parse", "--show-toplevel"]);
  if (topR.code !== 0) {
    throw new Stop(SHIP_EXIT.REFUSED, "refused: not inside a git repository");
  }
  const top = topR.stdout.trim();
  const remote = (await d.run("git", ["config", "--get", "remote.origin.url"])).stdout.trim();
  const repo = repoFromRemote(remote);
  if (!repo) throw new Stop(SHIP_EXIT.REFUSED, `refused: origin ${redactUrl(remote) || "(none)"} is not a Synap-core repo ship knows`);
  const slug = `${SHIP_OWNER}/${repo.name}`;
  const br = await d.run("git", ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (br.code !== 0 || !br.stdout.trim()) throw new Stop(SHIP_EXIT.REFUSED, "refused: detached HEAD: work on a branch <type>/<slug>");
  const branch = br.stdout.trim();
  const bad = branchRefusal(branch, repo.landing);
  if (bad) throw new Stop(SHIP_EXIT.REFUSED, `refused: ${bad}`);
  // Tracked changes only: a shared tree always holds stray untracked files, and ship ships HEAD, never the tree.
  const dirty = (await git(["status", "--porcelain", "--untracked-files=no"], "could not read the tree")).split("\n").filter(Boolean);
  if (dirty.length) {
    throw new Stop(SHIP_EXIT.REFUSED, `refused: the tree has ${dirty.length} uncommitted change(s): commit them first (ship ships a commit, never the tree)`);
  }
  if (o.fetch !== false) await git(["fetch", "-q", "origin", repo.landing], `could not fetch origin/${repo.landing}`);
  const sha = await git(["rev-parse", "HEAD"], "could not read HEAD");
  const trailerOf = async (rev: string) =>
    (await git(["log", "-1", "--format=%(trailers:key=Pod-Session,valueonly,separator=%x2C)", rev], "could not read a trailer")).split(",")[0].trim();
  // The Pod-Session trailer is a private repo's link to its session: the
  // devbox auto-revert of a red commit on main reaches the session through
  // it (rule devbox-gates). A public repo's change reaches its session
  // through the PR body's `Pod session:` line, so there the session is
  // --session, else the bound one, and trailers are not read.
  const trailered = repo.cls === "private";
  const headTrailer = trailered ? await trailerOf("HEAD") : "";
  const session = o.session || headTrailer || d.boundSession() || "";
  if (!session) {
    throw new Stop(SHIP_EXIT.REFUSED, `refused: no pod session: pass --session <id>, or work in a bound session${trailered ? " (a Pod-Session trailer on HEAD names it too)" : ""}`);
  }
  if (!UUID_RE.test(session)) throw new Stop(SHIP_EXIT.REFUSED, `refused: pod session "${session}" is not a uuid`);
  if (trailered && headTrailer && headTrailer !== session) {
    throw new Stop(SHIP_EXIT.REFUSED, `refused: HEAD's Pod-Session is ${headTrailer} but this run names ${session}: one change, one session`);
  }
  for (const w of [...(o.test ?? []), ...(o.negRef ? [o.negRef] : [])]) {
    const why = gateWordRefusal(w);
    if (why) throw new Stop(SHIP_EXIT.REFUSED, `refused: ${why}`);
  }

  let pr: OpenPr | null = null;
  if (repo.cls === "public") {
    const all = await ghJson<Array<OpenPr & { state?: string; headRefOid?: string }>>(
      ["pr", "list", "-R", slug, "--head", branch, "--state", "all", "--json", "number,url,isDraft,baseRefName,title,state,headRefOid"],
      `could not read the PRs of ${branch}`
    );
    pr = (all ?? []).find((p) => p.state === "OPEN") ?? null;
    // A re-run after the PR settled: that sha already shipped, or was turned down.
    const settled = pr ? undefined : (all ?? []).find((p) => p.headRefOid === sha && (p.state === "MERGED" || p.state === "CLOSED"));
    if (settled?.state === "MERGED") {
      say("pr", `#${settled.number} already merged ${branch}@${sha.slice(0, 8)}: nothing to ship (${settled.url})`);
      return SHIP_EXIT.OK;
    }
    if (settled?.state === "CLOSED") {
      throw new Stop(SHIP_EXIT.REFUSED, `refused: #${settled.number} was closed unmerged at ${branch}@${sha.slice(0, 8)}: reopen it, or commit the change it needs first (${settled.url})`);
    }
    if (!pr) {
      const ofSession = await ghJson<Array<{ number: number; headRefName?: string }>>(
        ["pr", "list", "-R", slug, "--state", "open", "--search", `"Pod session: ${session}" in:body`, "--json", "number,headRefName"],
        `could not read the open PRs of session ${session.slice(0, 8)}`
      );
      const others = (ofSession ?? []).filter((p) => p.headRefName !== branch);
      // GitHub's body search lags a new PR by up to a minute: the PRs the
      // session recorded on the pod (not yet met) count too.
      try {
        const row = await d.pod.getSession(session);
        for (const n of recordedOpenPrs(((row.outcomes ?? {}) as { outcomes?: SessionOutcome[] }).outcomes ?? [], repo.name)) {
          if (!others.some((p) => p.number === n)) others.push({ number: n, headRefName: "recorded on the session" });
        }
      } catch (e) {
        say("refuse", `session ${session.slice(0, 8)} unread (${firstLine(errText(e), 120)}): one PR per session checked by GitHub search only`);
      }
      const flags = prBody({ summary: "", session, gateLines: [], dependsOn: o.dependsOn, split: o.split });
      const second = secondPrRefusal(others, flags, session);
      if (second) throw new Stop(SHIP_EXIT.REFUSED, `refused: ${second}`);
    }
  }
  say("refuse", `none · ${repo.name} (${repo.cls}) · ${branch}@${sha.slice(0, 8)} · session ${session.slice(0, 8)}${pr ? ` · PR #${pr.number} ${pr.isDraft ? "draft" : "ready"}` : ""}`);

  const lr = await d.run("git", ["ls-remote", "origin", `refs/heads/${branch}`]);
  if (lr.code !== 0) throw new Stop(SHIP_EXIT.PROBLEM, `could not read origin's ${branch}: ${firstLine(lr.stderr)}`);
  const remoteSha = (lr.stdout.split("\t")[0] ?? "").trim();
  // HEAD before any base follow: origin's branch may be rewritten only when
  // every commit it holds is in this history (else a peer's commit is lost).
  const remoteInPre = !remoteSha || (await c.gitOk(["merge-base", "--is-ancestor", remoteSha, sha]));
  const base = `origin/${repo.landing}`;
  return {
    repo,
    slug,
    branch,
    top,
    session,
    trailered,
    sha,
    pr,
    remoteSha,
    remoteInPre,
    base,
    baseBranch: repo.landing,
    rangeBase: base,
    followed: false,
    changed: [],
    pushedNow: false,
    gateGreen: false,
    gateLines: [],
    num: 0,
    url: "",
    title: "",
    isDraft: false,
  };
}

// ── 2. base ──────────────────────────────────────────────────────────────
async function followBase(c: Ctx, s: State): Promise<void> {
  const { o, d, dry, say, would, git, gitOk, gh, ghJson } = c;
  const { repo, slug, branch, pr } = s;
  const stackBase = o.base ?? (pr?.baseRefName && pr.baseRefName !== repo.landing ? pr.baseRefName : undefined);
  if (stackBase && stackBase !== repo.landing) {
    const bps = await ghJson<Array<{ number: number; state: string; mergedAt?: string | null; headRefOid: string }>>(
      ["pr", "list", "-R", slug, "--head", stackBase, "--state", "all", "--json", "number,state,mergedAt,headRefOid", "--limit", "1"],
      `could not read the PR of base ${stackBase}`
    );
    const bp = bps?.[0];
    if (bp?.mergedAt) {
      // The squash commit on main holds the base's changes under another sha:
      // replay only this branch's own commits onto main.
      await d.run("git", ["fetch", "-q", "origin", `refs/pull/${bp.number}/head`]);
      if (!(await gitOk(["cat-file", "-e", `${bp.headRefOid}^{commit}`]))) {
        throw new Stop(SHIP_EXIT.PROBLEM, `base ${stackBase} (#${bp.number}) merged, but its tip ${bp.headRefOid.slice(0, 8)} is not in this clone: git fetch origin refs/pull/${bp.number}/head`);
      }
      // Only a branch that still holds the base's tip has its commits to drop;
      // a re-run after the follow holds main instead and rebases nothing.
      const holdsTip = await gitOk(["merge-base", "--is-ancestor", bp.headRefOid, "HEAD"]);
      const onto = bp.headRefOid;
      if (holdsTip && !s.remoteInPre) {
        throw new Stop(SHIP_EXIT.REFUSED, `refused: origin/${branch} (${s.remoteSha.slice(0, 8)}) holds commits this clone lacks: following the merged base would push over them. git fetch origin ${branch} and merge it, then ship again`);
      }
      if (holdsTip) s.followed = true;
      if (!holdsTip) {
        say("base", `${stackBase} (#${bp.number}) was merged and this branch no longer holds its tip: already followed, nothing to rebase`);
      } else if (dry) {
        s.rangeBase = onto;
        would("base", `run git rebase --onto ${s.base} ${onto.slice(0, 8)} (base ${stackBase} #${bp.number} was merged)`);
      } else {
        const r = await d.run("git", ["rebase", "--onto", s.base, onto]);
        if (r.code !== 0) {
          await d.run("git", ["rebase", "--abort"]);
          throw new Stop(SHIP_EXIT.PROBLEM, `following merged base ${stackBase} (#${bp.number}) conflicts; the rebase was aborted, nothing changed. Resolve by hand: git rebase --onto ${s.base} ${onto.slice(0, 8)}`);
        }
        s.sha = await git(["rev-parse", "HEAD"], "could not read HEAD");
        say("base", `followed: ${stackBase} (#${bp.number}) was merged; rebased onto ${s.base}, now ${s.sha.slice(0, 8)}`);
      }
      if (pr && pr.baseRefName !== repo.landing) {
        if (dry) would("base", `run gh pr edit ${pr.number} --base ${repo.landing}`);
        else {
          await gh(["pr", "edit", String(pr.number), "-R", slug, "--base", repo.landing], `could not retarget PR #${pr.number} to ${repo.landing}`);
          say("base", `PR #${pr.number} now targets ${repo.landing}`);
        }
      }
    } else if (bp && bp.state === "CLOSED") {
      throw new Stop(SHIP_EXIT.PROBLEM, `base ${stackBase} (#${bp.number}) was closed without merging: move this branch onto ${s.base} yourself`);
    } else {
      await git(["fetch", "-q", "origin", stackBase], `could not fetch origin/${stackBase}`);
      s.base = s.rangeBase = `origin/${stackBase}`;
      s.baseBranch = stackBase;
      say("base", `stacked on ${stackBase}${bp ? ` (#${bp.number}, open)` : ""}: gated and opened against it`);
    }
  } else if (!(await gitOk(["merge-base", "--is-ancestor", s.base, "HEAD"]))) {
    const behind = (await d.run("git", ["rev-list", "--count", `HEAD..${s.base}`])).stdout.trim() || "?";
    if (repo.cls === "private") {
      throw new Stop(SHIP_EXIT.REFUSED, `refused: not rebased on ${s.base} (${behind} commits behind): git rebase ${s.base} (the gated sha is the one that lands)`);
    }
    say("base", `${behind} commit(s) behind ${s.base}: CI tests the merge with ${repo.landing}`);
  } else {
    say("base", `on ${s.base}`);
  }
}

/** The commits beyond the base (none: nothing to ship), their trailers (private repo), the files they change. */
async function readCommits(c: Ctx, s: State): Promise<void> {
  const { git } = c;
  const { rangeBase, session } = s;
  const commits = (await git(["rev-list", `${rangeBase}..HEAD`], "could not list the commits")).split("\n").filter(Boolean);
  if (!commits.length) throw new Stop(SHIP_EXIT.REFUSED, `refused: nothing to ship: HEAD has no commit beyond ${rangeBase}`);
  if (s.trailered) {
    const trailers = await git(["log", "--format=%H%x1f%(trailers:key=Pod-Session,valueonly,separator=%x2C)%x1e", `${rangeBase}..HEAD`], "could not read the trailers");
    const missing = trailers
      .split("\x1e")
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !(l.split("\x1f")[1] ?? "").trim())
      .map((l) => l.slice(0, 8));
    if (missing.length) {
      throw new Stop(SHIP_EXIT.REFUSED, `refused: ${missing.length} of ${commits.length} commit(s) lack a Pod-Session trailer (${missing.slice(0, 3).join(", ")}): git rebase -x 'git commit --amend --no-edit --trailer "Pod-Session: ${session}"' ${rangeBase}`);
    }
  }
  s.changed = (await git(["diff", "-z", "--name-only", "--diff-filter=d", `${rangeBase}...HEAD`], "could not list the changed files"))
    .split("\0")
    .filter(Boolean);
}

// ── 3. push ──────────────────────────────────────────────────────────────
async function push(c: Ctx, s: State): Promise<void> {
  const { d, dry, say, would, git, gitOk } = c;
  const { branch, sha, remoteSha, pr } = s;
  const fetchUrl = await git(["remote", "get-url", "origin"], "could not read origin's URL");
  const pushUrl = await git(["remote", "get-url", "--push", "origin"], "could not read origin's push URL");
  if (fetchUrl !== pushUrl) {
    throw new Stop(SHIP_EXIT.REFUSED, `refused: origin pushes to ${redactUrl(pushUrl)} but reads from ${redactUrl(fetchUrl)}: ship pushes only where it reads`);
  }
  if (remoteSha && remoteSha === sha) {
    say("push", `none: origin already has ${branch}@${sha.slice(0, 8)}`);
    return;
  }
  let lease = "";
  // A dry-run did not rebase: the follow it prints rewrites the branch all the same.
  if (remoteSha && ((dry && s.followed) || !(await gitOk(["merge-base", "--is-ancestor", remoteSha, "HEAD"])))) {
    // Only ship's own base follow rewrites the branch, and only over commits
    // the pre-rebase HEAD held, pinned to the sha it read.
    if (s.followed && s.remoteInPre) lease = remoteSha;
    else throw new Stop(SHIP_EXIT.REFUSED, `refused: origin/${branch} (${remoteSha.slice(0, 8)}) is not in HEAD's history: never --force; merge it in, or use a new branch`);
  }
  await preflight(c, s);
  if (pr && !pr.isDraft) say("push", `PR #${pr.number} is ready: this push starts its CI (push a finished slice once)`);
  const args = ["push", "-q", ...(lease ? [`--force-with-lease=refs/heads/${branch}:${lease}`] : []), "origin", `refs/heads/${branch}:refs/heads/${branch}`];
  if (dry) would("push", `run git ${args.join(" ")}`);
  else {
    const r = await d.run("git", args, 180_000);
    if (r.code !== 0) throw new Stop(SHIP_EXIT.PROBLEM, `git push failed: ${firstLine(r.stderr || r.stdout)}`);
    s.pushedNow = true;
    say("push", `pushed ${branch}@${sha.slice(0, 8)}${lease ? ` (the base follow rewrote it; lease on ${lease.slice(0, 8)})` : ""}`);
  }
}

/**
 * Rule github-ci (Do 6): `pnpm preflight` before every push, in a repo whose
 * package.json at HEAD has that script (backend, relay-app). Tiers 0 and 1,
 * under a minute, on the Mac. The tree is clean (refuse), so it checks HEAD.
 * A red refuses the push with the end of its output.
 */
async function preflight(c: Ctx, s: State): Promise<void> {
  const { d, dry, say, would } = c;
  const pkg = await d.run("git", ["show", "HEAD:package.json"]);
  let scripts: Record<string, unknown> | undefined;
  if (pkg.code === 0) {
    try {
      scripts = (JSON.parse(pkg.stdout) as { scripts?: Record<string, unknown> } | null)?.scripts;
    } catch {
      throw new Stop(SHIP_EXIT.PROBLEM, "package.json at HEAD is not JSON: cannot tell whether this repo has a preflight (fix it, commit, ship again)");
    }
  }
  if (typeof scripts?.preflight !== "string") {
    say("push", `no preflight script in ${s.repo.name}: none to run`);
    return;
  }
  const args = ["--dir", s.top, "preflight"];
  if (dry) {
    would("push", `run pnpm ${args.join(" ")} before the push`);
    return;
  }
  const r = await d.run("pnpm", args, 300_000);
  if (r.code !== 0) {
    if (/ENOENT/.test(r.stderr) && !r.stdout) throw new Stop(SHIP_EXIT.PROBLEM, `could not run pnpm preflight: ${firstLine(r.stderr)}`);
    const tail = redactUrl(`${r.stdout}\n${r.stderr}`).split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-20);
    for (const l of tail) d.out(`    | ${l}`);
    throw new Stop(SHIP_EXIT.REFUSED, `refused: pnpm preflight is red (exit ${r.code}): fix it, commit, ship again (nothing was pushed)`);
  }
  say("push", "pnpm preflight green");
}

// ── 4. gate ──────────────────────────────────────────────────────────────
async function gate(c: Ctx, s: State): Promise<void> {
  const { o, say } = c;
  const { pr } = s;
  if (pr && !pr.isDraft) {
    say("gate", `none: PR #${pr.number} is ready, its CI answers (never re-gate a pushed sha)`);
    s.gateGreen = true;
    return;
  }
  const name = o.name ?? jobNameFor(s.branch);
  if (!JOB_NAME_RE.test(name)) throw new Stop(SHIP_EXIT.REFUSED, `refused: job name "${name}" is not [a-z0-9][a-z0-9-]*: pass --name <job>`);
  const plan = planGates(s.repo, s.changed, o.test ?? [], name);
  for (const j of plan.jobs) {
    for (const w of jobWords(j)) {
      const why = gateWordRefusal(w);
      if (why) throw new Stop(SHIP_EXIT.REFUSED, `refused: ${why} (rename it)`);
    }
  }
  for (const n of plan.notes) say("gate", n);
  if (!plan.jobs.length) {
    say("gate", "none on the devbox");
    s.gateGreen = true;
    return;
  }
  s.gateGreen = await runGate(c, plan.jobs, s.repo.dir, s.sha, s.session, s.gateLines);
}

/** The gate: join / reuse / queue each job, wait, read the verdicts and the negative control. */
async function runGate(c: Ctx, jobs: GateJob[], dir: string, sha: string, session: string, gateLines: string[]): Promise<boolean> {
  const { o, d, dry, say, would, ssh, readStatus, pollMs, gateTimeoutMs, host } = c;
  const s8 = sha.slice(0, 8);
  let st = await readStatus();
  const waits: Array<{ job: GateJob; name: string; ours: boolean }> = [];
  const runs = new Map<string, DevboxRun>();
  for (const job of jobs) {
    // With --neg-ref the light job is ours: a run or job of someone else may
    // carry no NEG_REF (or another), so it cannot prove the control.
    const needNeg = !!o.negRef && job.neg;
    let f = findJob(st, job, dir, sha);
    if (needNeg && f.kind === "live" && f.name !== job.name) f = { kind: "none" };
    if (needNeg && f.kind === "done") {
      const negDone = f.run.name === job.name ? negRunOf(st, job.name, o.negRef as string, f.run.started) : null;
      if (!negDone) {
        say("gate", `${f.run.name} answered ${dir}@${s8} with no negative control at ${o.negRef}: queued again with it`);
        f = { kind: "none" };
      }
    }
    if (f.kind === "live") {
      say("gate", `joins ${f.name}, already ${f.position ? `queued (position ${f.position})` : "running"} at ${dir}@${s8}`);
      waits.push({ job, name: f.name, ours: f.name === job.name });
    } else if (f.kind === "done") {
      say("gate", `answered by ${f.run.name} at ${dir}@${s8} (${f.run.status}): not queued again`);
      runs.set(job.name, f.run);
    } else if (dry) {
      would("gate", `queue ${gateLine(job, dir, sha, o.negRef)}`);
    } else {
      const r = await ssh(queueCommand(job, dir, sha, session, o.negRef), 60_000);
      if (r.code !== 0) throw new Stop(SHIP_EXIT.INFRA, `could not queue ${job.name} (ssh ${host}): ${firstLine(r.stderr || r.stdout)}`);
      say("gate", `queued ${gateLine(job, dir, sha, o.negRef)} (result posts to session ${session.slice(0, 8)})`);
      waits.push({ job, name: job.name, ours: true });
    }
    gateLines.push(gateLine(job, dir, sha, o.negRef));
  }
  if (dry) {
    const known = [...runs.values()];
    if (known.some((r) => verdictOf(r) !== "green")) {
      throw new Stop(SHIP_EXIT.PROBLEM, `the devbox already answered ${s8} and it is not green (${known.map((r) => verdictLine(r, dir, sha)).join("; ")}): fix it first`);
    }
    if (known.length < jobs.length) say("gate", "would wait for the verdict (INFRA is not red); the steps below assume it goes green");
    return true;
  }
  if (waits.length && o.wait === false) {
    throw new Stop(SHIP_EXIT.WAITING, `the gate runs (${waits.map((w) => w.name).join(", ")}): run synap ship again to read it (it joins the job)`);
  }

  const deadline = d.now() + gateTimeoutMs;
  const unseenSince = new Map<string, number>();
  let pending = [...waits];
  while (pending.length) {
    await d.sleep(pollMs);
    st = await readStatus();
    pending = pending.filter((w) => {
      const { live, run } = runOf(st, w.name, dir, sha);
      if (run) {
        runs.set(w.job.name, run);
        return false;
      }
      if (!live) {
        const t = unseenSince.get(w.name) ?? d.now();
        unseenSince.set(w.name, t);
        if (d.now() - t > 5 * 60_000) throw new Stop(SHIP_EXIT.INFRA, `job ${w.name} is neither queued nor finished on the devbox: read ~/wt/${w.name}.out`);
      }
      return true;
    });
    if (pending.length && d.now() > deadline) {
      throw new Stop(SHIP_EXIT.WAITING, `the gate is still running (${pending.map((w) => w.name).join(", ")}): run synap ship again (it joins the job)`);
    }
  }

  // The verdicts. INFRA is not red: no code changes for it.
  gateLines.length = 0;
  let red = false;
  let infra = "";
  for (const job of jobs) {
    const r = runs.get(job.name) as DevboxRun;
    gateLines.push(gateLine(job, dir, sha, o.negRef), verdictLine(r, dir, sha));
    say("gate", verdictLine(r, dir, sha));
    const v = verdictOf(r);
    if (v === "red") {
      red = true;
      for (const l of redLines(r)) say("gate", `  - ${l}`);
      if (redsAreMains(r)) say("gate", "every red is main's too: not this change's; say so in the PR");
    } else if (v === "infra") {
      infra ||= `${r.name}: ${firstLine(String(r.infra ?? r.status ?? "no verdict"), 160)}`;
    }
  }
  if (infra) throw new Stop(SHIP_EXIT.INFRA, `INFRA, not a verdict (${infra}): change no code; run synap ship again once the devbox can answer`);
  if (red) throw new Stop(SHIP_EXIT.PROBLEM, `the gate is red at ${s8}: fix it, commit, run synap ship again (no PR opened or marked ready)`);

  // The negative control rides the light job: it must go red.
  const lightJob = jobs.find((j) => j.neg);
  if (o.negRef && lightJob) {
    const pos = runs.get(lightJob.name) as DevboxRun;
    const queuedByUs = waits.some((w) => w.job === lightJob && w.ours);
    let neg = negRunOf(st, lightJob.name, o.negRef, pos.started);
    while (!neg && queuedByUs) {
      if (d.now() > deadline) throw new Stop(SHIP_EXIT.WAITING, `the negative control ${lightJob.name}-neg is still running: run synap ship again`);
      await d.sleep(pollMs);
      st = await readStatus();
      neg = negRunOf(st, lightJob.name, o.negRef, pos.started);
    }
    if (!neg) {
      throw new Stop(SHIP_EXIT.WAITING, `no negative control at ${o.negRef} ran with ${pos.name}: not proven, so no PR. Run synap ship again (it queues the job with NEG_REF)`);
    } else {
      const v = verdictOf(neg);
      const line = `negative control ${neg.name} at ${o.negRef}: ${v === "red" ? "RED (good)" : v === "green" ? "GREEN" : String(neg.status).toUpperCase()}${v === "red" ? ` · ${redLines(neg).slice(0, 2).join("; ")}` : ""}`;
      say("gate", line);
      gateLines.push(line);
      if (v === "green") throw new Stop(SHIP_EXIT.PROBLEM, `the negative control went green: the gated tests do not catch the change at ${o.negRef}`);
      if (v === "infra") throw new Stop(SHIP_EXIT.INFRA, `the negative control did not answer (${firstLine(String(neg.infra ?? neg.status), 160)}): not red, not proven`);
    }
  }
  return true;
}

// ── 5. land (private): ship stops at the gate ────────────────────────────
function land(c: Ctx, s: State): number {
  const cmd = `git push origin ${s.sha}:${s.repo.landing}`;
  c.say("land", `ship never pushes to ${s.repo.landing}: run \`${cmd}\` (the bridge lets a green-gated sha through), then record commit-${s.repo.name}-${s.sha.slice(0, 8)} on session ${s.session.slice(0, 8)}`);
  return SHIP_EXIT.OK;
}

// ── 5. pr (public) ───────────────────────────────────────────────────────
async function openPr(c: Ctx, s: State): Promise<Next> {
  const { o, d, dry, say, would, git, gh } = c;
  const { pr, rangeBase, session, slug, branch } = s;
  if (pr) {
    s.num = pr.number;
    s.url = pr.url;
    s.title = pr.title ?? "";
    s.isDraft = pr.isDraft;
    say("pr", `#${s.num} is open (${s.isDraft ? "draft" : "ready"}): ${s.url}`);
    return undefined;
  }
  s.title = o.title ?? (await git(["log", "--reverse", "--format=%s", `${rangeBase}..HEAD`], "could not read the commits")).split("\n")[0];
  const summary = o.summary ?? (await git(["log", "--reverse", "--format=- %s", `${rangeBase}..HEAD`], "could not read the commits"));
  const body = prBody({ summary, session, gateLines: s.gateLines, dependsOn: o.dependsOn, companion: o.companion, split: o.split });
  const readyNow = s.gateGreen && !o.draft;
  const args = ["pr", "create", "-R", slug, "--base", s.baseBranch, "--head", branch, "--title", s.title, "--body", body, ...(readyNow ? [] : ["--draft"])];
  if (dry) {
    would("pr", `open a ${readyNow ? "ready" : "draft"} PR "${s.title}" into ${s.baseBranch}, body:`);
    for (const l of body.trimEnd().split("\n")) d.out(`    | ${l}`);
    say("ready", readyNow ? "would be opened ready: the gate is green, so no draft run to cancel" : "would stay a draft");
    say("record", `would record the PR as the session's output (claimed now only when it is the PR output the playbook declared)`);
    say("hold", readyNow ? `would hold session ${session.slice(0, 8)} until the PR settles (wake on red, merged or closed)` : "would not hold: a draft's checks do not count");
    return SHIP_EXIT.OK;
  }
  const out = await gh(args, "gh pr create failed");
  const made = prFromGhOutput(out);
  if (!made) throw new Stop(SHIP_EXIT.PROBLEM, `gh printed no PR url: ${firstLine(out)}`);
  s.num = made.number;
  s.url = made.url;
  s.isDraft = !readyNow;
  say("pr", `opened #${s.num} ${readyNow ? "ready" : "as a draft"}: ${s.url}`);
  return undefined;
}

// ── 6. ready ─────────────────────────────────────────────────────────────
async function markReady(c: Ctx, s: State): Promise<void> {
  const { o, d, dry, say, would, gh, ghJson, pollMs, gateTimeoutMs } = c;
  const { pr, num, slug, sha } = s;
  if (!pr) {
    say("ready", s.isDraft ? `#${num} stays a draft${o.draft ? " (--draft)" : ": the gate is not green"}` : "opened ready: the gate is green, so there was no draft run to cancel");
    return;
  }
  if (!pr.isDraft) {
    say("ready", `#${num} is already ready`);
    return;
  }
  if (o.draft) return say("ready", `#${num} stays a draft (--draft)`);
  if (!s.gateGreen) return say("ready", `#${num} stays a draft: the gate is not green`);
  const started = d.now();
  const deadline = started + gateTimeoutMs;
  let told = false;
  for (;;) {
    const v = await ghJson<{ headRefOid?: string; statusCheckRollup?: Array<{ status?: string; state?: string; name?: string }> }>(
      ["pr", "view", String(num), "-R", slug, "--json", "headRefOid,statusCheckRollup"],
      `could not read PR #${num}'s checks`
    );
    const runs = await ghJson<Array<{ status?: string }>>(
      ["run", "list", "-R", slug, "--commit", sha, "--json", "status", "--limit", "50"],
      `could not read the runs of ${sha.slice(0, 8)}`
    );
    // GitHub shows a push late: until the PR's head is this sha, its rollup
    // is the OLD head's; until a run exists for a sha ship just pushed, the
    // draft's run may not have started (up to 5 min).
    const why =
      v?.headRefOid !== sha
        ? `GitHub still shows head ${String(v?.headRefOid ?? "?").slice(0, 8)}, not ${sha.slice(0, 8)}`
        : (runs ?? []).some((r) => r.status !== "completed") || (v?.statusCheckRollup ?? []).some((x) => PENDING_CHECK.has(String(x.status ?? x.state ?? "").toUpperCase()))
          ? "the draft's run of this head is still going"
          : s.pushedNow && !(runs ?? []).length && d.now() - started < 5 * 60_000
            ? "the draft's run of this head has not started yet"
            : "";
    if (!why) break;
    if (dry) {
      say("ready", `would wait (${why}): marking ready now would cancel it`);
      break;
    }
    if (!told) say("ready", `waiting before ready (${why}): marking ready now would cancel it`);
    told = true;
    if (d.now() > deadline) throw new Stop(SHIP_EXIT.WAITING, `#${num}'s draft run is still going: run synap ship again to mark it ready`);
    await d.sleep(pollMs);
  }
  if (dry) {
    would("ready", `run gh pr ready ${num}`);
    s.isDraft = false; // the steps below read as after it
  } else {
    await gh(["pr", "ready", String(num), "-R", slug], `could not mark #${num} ready`);
    say("ready", `marked #${num} ready (the gate is green)`);
    s.isDraft = false;
  }
}

// ── 7. record, hold ──────────────────────────────────────────────────────
async function recordAndHold(c: Ctx, s: State): Promise<number> {
  const { d, dry, say, would } = c;
  const { repo, num, url, title, session } = s;
  let row: Record<string, unknown>;
  try {
    row = await d.pod.getSession(session);
  } catch (e) {
    if (dry) {
      say("record", `session ${session.slice(0, 8)} unread (${firstLine(errText(e), 120)}): a real run stops here`);
      row = {};
    } else throw new Stop(SHIP_EXIT.PROBLEM, `PR #${num} is open, but session ${session.slice(0, 8)} could not be read (${firstLine(errText(e))}): record it by hand`);
  }
  const section = (row.outcomes ?? {}) as { status?: string; outcomes?: SessionOutcome[] };
  const { key, declared } = prOutputKey(section.outcomes ?? [], repo.name, num, url);
  const label = `${repo.name}#${num} ${title}`.slice(0, 160);
  // Rule work-units: the PR output the playbook declared is completed when the
  // PR opens (its merge criterion grades the merge); a `pr-<repo>-<n>` output
  // is completed at the merge, never before.
  if (section.status === "unavailable") say("record", "the session's outputs did not load: recording under the default key");
  if (dry) would("record", `record ${key} (${url})${declared ? " and claim it" : "; it is completed at the merge"}`);
  else {
    try {
      await d.pod.patchSession(session, { outcomes: [{ key, kind: "pull_request", label, ref: { url } }] });
      if (declared) {
        const r = await d.pod.completeOutput(session, key);
        say("record", `${key} (the PR output the playbook declared) → ${String(r.result ?? r.status ?? "sent")}`);
      } else {
        say("record", `${key} recorded; complete it once the PR is merged, never before`);
      }
    } catch (e) {
      throw new Stop(SHIP_EXIT.PROBLEM, `PR #${num} is open, but recording it failed: ${firstLine(errText(e))}`);
    }
  }

  if (s.isDraft) {
    say("hold", `none: #${num} is a draft and a draft's checks do not count; hold once it is ready`);
    return SHIP_EXIT.OK;
  }
  const status = typeof row.status === "string" ? row.status : undefined;
  if (status === "paused") {
    // A paused session already waits on something (this PR, or another
    // thing): a second pause would overwrite that hold.
    say("hold", `none: session ${session.slice(0, 8)} is already paused; its hold is left as it is`);
    return SHIP_EXIT.OK;
  }
  if (status && status !== "active") {
    say("hold", `none: session ${session.slice(0, 8)} is ${status}`);
    return SHIP_EXIT.OK;
  }
  const ref = prHoldRef(repo.name, num);
  const holdBody = (to: string) => ({
    status: "paused",
    ...(status ? { expectedStatus: status } : {}),
    hold: {
      on: "external",
      ref,
      reason: `waits for ${repo.name}#${num} to settle: checks red, merged or closed`,
      until: { moves: ref, to },
      wake: true,
    },
  });
  if (dry) {
    would("hold", `hold session ${session.slice(0, 8)} until ${ref} settles (wake: true)`);
    return SHIP_EXIT.OK;
  }
  try {
    await d.pod.patchSession(session, holdBody("settles"));
    say("hold", `session ${session.slice(0, 8)} waits until #${num} settles (red, merged or closed); it wakes then`);
  } catch (e) {
    const msg = errText(e);
    if (!settlesUnknown(msg)) throw new Stop(SHIP_EXIT.PROBLEM, `PR #${num} is open and recorded, but the hold failed: ${firstLine(msg)}`);
    try {
      await d.pod.patchSession(session, holdBody("checks_failed"));
    } catch (e2) {
      throw new Stop(SHIP_EXIT.PROBLEM, `PR #${num} is open and recorded, but the hold failed: ${firstLine(errText(e2))}`);
    }
    say("hold", `the pod does not take "settles" yet (backend#1697 not deployed): session ${session.slice(0, 8)} waits on #${num}'s checks ending red (checks_failed); a merge or a close will not wake it`);
  }
  say("done", `#${num} ${url}`);
  return SHIP_EXIT.OK;
}

// ── The CLI door: real git, gh, ssh and the pod ──────────────────────────

export interface ShipCliOptions extends Omit<ShipOptions, "summary" | "gateTimeoutMs" | "pollMs"> {
  bodyFile?: string;
  gateTimeout?: string;
  verify?: boolean;
}

function runReal(cmd: string, args: string[], timeoutMs = 120_000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      // A non-zero exit carries its code; a spawn failure (ENOENT) or a timeout reads as 1.
      const code = !err ? 0 : typeof err.code === "number" ? err.code : 1;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr || (err ? err.message : "")) });
    });
  });
}

export async function shipCommand(opts: ShipCliOptions): Promise<void> {
  const { resolveHubConfig, resolveActiveSessionId, hubGet, hubPatch, hubPost, HubError } = await import("../lib/hub-client.js");
  const podMessage = (e: unknown) => (e instanceof HubError ? e.detail || e.message : (e as Error)?.message ?? String(e));
  const cfg = () => resolveHubConfig();
  const minutes = opts.gateTimeout ? Number(String(opts.gateTimeout).replace(/m$/, "")) : NaN;
  let summary: string | undefined;
  if (opts.bodyFile) {
    try {
      summary = readFileSync(opts.bodyFile, "utf8");
    } catch (e) {
      console.log(`ship stop: could not read --body-file ${opts.bodyFile}: ${(e as Error).message}`);
      process.exitCode = SHIP_EXIT.REFUSED;
      return;
    }
  }
  /** One hub call; a failure carries the pod's own words. */
  const viaPod = async (call: () => Promise<unknown>): Promise<Record<string, unknown>> => {
    try {
      return (await call()) as Record<string, unknown>;
    } catch (e) {
      throw new Error(podMessage(e));
    }
  };
  const deps: ShipDeps = {
    run: (cmd, args, t) => runReal(cmd, args, t),
    pod: {
      getSession: async (id) => viaPod(async () => hubGet(`/focus-sessions/${id}`, {}, await cfg())),
      patchSession: async (id, body) => viaPod(async () => hubPatch(`/focus-sessions/${id}`, body, await cfg())),
      completeOutput: async (id, key) => viaPod(async () => hubPost(`/focus-sessions/${id}/outputs/complete`, { output: key }, await cfg())),
    },
    env: process.env,
    boundSession: () => resolveActiveSessionId(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    out: (l) => console.log(l),
  };
  process.exitCode = await runShip(
    {
      ...opts,
      // commander's --no-verify sets verify:false.
      noVerify: opts.verify === false,
      summary,
      gateTimeoutMs: Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : undefined,
    },
    deps
  );
}
