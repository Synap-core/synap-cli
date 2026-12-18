/**
 * `synap ship`: the pure half. Which repo this is, which devbox gate answers a
 * diff, whether a devbox run at a sha covers that gate, what its verdict is,
 * the PR body, the one-PR-per-session refusal and the PR output key. No I/O
 * here: `commands/ship.ts` reads git, gh, the devbox and the pod and asks
 * these functions what the facts mean.
 *
 * Ported from synap-bridge `bin/ship.zsh` (gate pick, cover and verdict
 * rules), which retires once this has run a week (plan e577f49f, decision 9).
 */

// ── Repos ────────────────────────────────────────────────────────────────

export type RepoClass = "public" | "private";

export interface RepoInfo {
  /** GitHub name under Synap-core (`backend`, `app-bases`). */
  name: string;
  /** The tree name the devbox lays it out as (`synap-backend`). */
  dir: string;
  /** The branch a change lands on. */
  landing: string;
  /**
   * public = lands through a PR (backend, synap-cli: a ruleset protects main);
   * private = a gated commit on main the bridge lets through (rule work-units).
   */
  cls: RepoClass;
}

export const SHIP_OWNER = "Synap-core";

const REPOS: Record<string, Omit<RepoInfo, "name">> = {
  backend: { dir: "synap-backend", landing: "main", cls: "public" },
  "synap-cli": { dir: "synap-cli", landing: "main", cls: "public" },
  "app-bases": { dir: "synap-app", landing: "main", cls: "private" },
  browser: { dir: "browser", landing: "main", cls: "private" },
  "relay-app": { dir: "relay-app", landing: "main", cls: "private" },
  "control-plane-api": { dir: "synap-control-plane-api", landing: "main", cls: "private" },
  "control-plane-dashboard": { dir: "synap-control-plane-dashboard", landing: "main", cls: "private" },
  "synap-bridge": { dir: "synap-bridge", landing: "master", cls: "private" },
  "site-content-studio": { dir: "site-content-studio", landing: "main", cls: "private" },
  "intelligence-hub": { dir: "synap-intelligence-service", landing: "main", cls: "private" },
};

/** `git@github.com:Synap-core/backend.git` / `https://…/Synap-core/backend` → the repo, else null. */
export function repoFromRemote(url: string): RepoInfo | null {
  const m = url.trim().match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (!m || m[1].toLowerCase() !== SHIP_OWNER.toLowerCase()) return null;
  const name = m[2];
  const r = REPOS[name];
  return r ? { name, ...r } : null;
}

/** A remote URL with any credentials hidden (`https://<token>@github.com`). */
export function redactUrl(s: string): string {
  return s.replace(/\/\/[^@/\s]+@/g, "//***@");
}

// ── Refusals that need no I/O ────────────────────────────────────────────

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BRANCH_RE = /^(feat|fix|chore|docs|refactor|test|perf|build|ci|style|revert)\/[a-z0-9][a-z0-9._-]*$/;

/** Why this branch may not ship, or null. */
export function branchRefusal(branch: string, landing: string): string | null {
  if (branch === "main" || branch === "master" || branch === landing) {
    return `you are on ${branch}: work on a branch <type>/<slug> in your own worktree; ${landing} changes only through the merge bot or the bridge`;
  }
  if (branch.startsWith("negctl/")) {
    return `${branch} is a negative control: it rides its positive job (--neg-ref) and never ships`;
  }
  if (!BRANCH_RE.test(branch)) {
    return `branch "${branch}" breaks <type>/<slug> (feat|fix|chore|docs|refactor|test|perf|build|ci|style|revert): git branch -m <type>/<slug>`;
  }
  return null;
}

/** What ship never does, asked by flag or environment. */
export function forbiddenAsk(
  flags: { force?: boolean; merge?: boolean; enqueue?: boolean; admin?: boolean; noVerify?: boolean },
  env: Record<string, string | undefined>
): string | null {
  if (flags.force) return "--force: ship never rewrites a branch by force";
  if (flags.merge || flags.admin) {
    return `${flags.merge ? "--merge" : "--admin"}: ship never merges; a backend PR lands through the merge queue (the merge bot enqueues a ready, green PR)`;
  }
  if (flags.enqueue) return "--enqueue: ship never enqueues; the merge bot does it once the PR is ready and green";
  if (flags.noVerify) return "--no-verify: the pre-push hook runs; SYNAP_HOOK_SKIP=1 is the deliberate bypass";
  if (env.HUSKY === "0") return "HUSKY=0 is set: the pre-push hook must run (unset it; SYNAP_HOOK_SKIP=1 is the deliberate bypass)";
  return null;
}

/** A word handed to `gate.sh` over ssh: one shell word, never an option. */
export function gateWordRefusal(w: string): string | null {
  if (!w) return "an empty gate word";
  if (w.startsWith("-")) return `"${w}" starts with "-": gate.sh would read it as an option`;
  if (/[\s'"\\`$]/.test(w)) return `"${w}" holds a blank, a quote, a backslash, \` or $: gate.sh cannot take it`;
  return null;
}

// ── The smallest standard gate for a diff ────────────────────────────────

export interface GateSpec {
  /** The gate word (`be-file`, `be-app-tsc`). */
  gate: string;
  /** Its arguments (`pod-admin`, test paths). */
  args: string[];
}

export interface GateJob {
  /** The devbox job (and tree) name. */
  name: string;
  specs: GateSpec[];
  /** Carries the negative control (only the light job: NEG_REF re-runs *-file / *-touched / *-tripwires). */
  neg: boolean;
}

export interface GatePlan {
  jobs: GateJob[];
  notes: string[];
}

const TEST_RE = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|mts|cts)$/;

export const isTestPath = (p: string): boolean => TEST_RE.test(p);

/** A job name made from a branch: `feat/ship-command` → `ship-command`. */
export function jobNameFor(branch: string): string {
  const tail = branch.includes("/") ? branch.slice(branch.indexOf("/") + 1) : branch;
  return tail.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "ship";
}

export const JOB_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The smallest standard gate (rule devbox-gates "You need X → run Y") for the
 * files a change touches. `extraTests` are the test files the author derived
 * (tests that reference a changed symbol), gated with the changed ones.
 */
export function planGates(
  repo: RepoInfo,
  changed: string[],
  extraTests: string[],
  name: string
): GatePlan {
  const tests = [...new Set([...changed.filter(isTestPath), ...extraTests])];
  const light: GateSpec[] = [];
  const heavy: GateSpec[] = [];
  const notes: string[] = [];
  const touches = (prefix: string) => changed.some((f) => f.startsWith(prefix));

  switch (repo.dir) {
    case "synap-backend": {
      const pkgTests = tests.filter((t) => !t.startsWith("apps/"));
      if (pkgTests.length) light.push({ gate: "be-file", args: pkgTests });
      const apps = [...new Set(changed.concat(tests).filter((f) => f.startsWith("apps/")).map((f) => f.split("/")[1]).filter(Boolean))].sort();
      for (const app of apps) {
        light.push({ gate: "be-app-tsc", args: [app] });
        const appTests = tests.filter((t) => t.startsWith(`apps/${app}/`));
        if (appTests.length) light.push({ gate: "be-app-file", args: [app, ...appTests] });
        light.push({ gate: "be-app-tripwires", args: [app] });
      }
      if (touches("packages/types/")) heavy.push({ gate: "be-types", args: [] });
      if (!light.length && !heavy.length) notes.push("no test, app or packages/types file changed: the PR's CI answers");
      break;
    }
    case "synap-app": {
      for (const l of ["headless", "hooks", "web"]) if (touches(`packages/${l}/`)) light.push({ gate: `app-tsc-${l}`, args: [] });
      const appTests = tests.filter((t) => t.startsWith("apps/"));
      if (appTests.length) notes.push(`${appTests.length} apps/* test file(s) are not run on the devbox: name them in the PR`);
      const pkgTests = tests.filter((t) => !t.startsWith("apps/"));
      if (pkgTests.length) light.push({ gate: "app-file", args: pkgTests });
      if (!light.length) light.push({ gate: "app-touched", args: [] });
      break;
    }
    case "browser":
    case "relay-app": {
      const p = repo.dir === "browser" ? "browser" : "relay";
      light.push({ gate: `${p}-tsc`, args: [] });
      if (tests.length) light.push({ gate: `${p}-file`, args: tests });
      break;
    }
    case "synap-control-plane-api":
      light.push({ gate: "ci-cp", args: [] });
      break;
    case "synap-control-plane-dashboard":
      light.push({ gate: "ci-cpd", args: [] });
      break;
    case "synap-bridge":
      light.push({ gate: "ci-bridge", args: [] });
      break;
    case "site-content-studio":
      light.push({ gate: "ci-cs", args: [] });
      break;
    case "synap-intelligence-service":
      light.push({ gate: "ci-is", args: [] });
      break;
    default:
      notes.push(`the devbox has no gate for ${repo.name}: the PR's CI answers`);
  }

  const jobs: GateJob[] = [];
  // be-types makes a job heavy: split it so the light gates run beside it.
  if (light.length) jobs.push({ name, specs: light, neg: true });
  if (heavy.length) jobs.push({ name: `${name}-h`, specs: heavy, neg: false });
  return { jobs, notes };
}

/** The words `gate.sh` takes after `<name> <repo> <ref>`. */
export const jobWords = (j: GateJob): string[] => j.specs.flatMap((s) => [s.gate, ...s.args]);

/** One shell word for the remote shell (every word is also refused if it holds a quote). */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The `gate.sh` call, as ssh runs it (detached: the result is read from the status reader). */
export function queueCommand(job: GateJob, dir: string, sha: string, session: string, negRef?: string): string {
  const env = [`GATE_POD_SESSION=${shq(session)}`, ...(negRef && job.neg ? [`NEG_REF=${shq(negRef)}`] : [])];
  return `${env.join(" ")} setsid -f nohup ~/wt/gate.sh ${[job.name, dir, sha, ...jobWords(job)].map(shq).join(" ")} > ~/wt/${job.name}.out 2>&1 < /dev/null`;
}

/** The same call as a person reads it (in the PR body and the status lines). */
export function gateLine(job: GateJob, dir: string, sha: string, negRef?: string): string {
  const q = (w: string) => (/^[\w@%+=:,./-]+$/.test(w) ? w : shq(w));
  const env = negRef && job.neg ? `NEG_REF=${negRef} ` : "";
  return `${env}~/wt/gate.sh ${[job.name, dir, sha, ...jobWords(job)].map(q).join(" ")}`;
}

// ── Reading the devbox status (`devbox-status.py --json`) ─────────────────

export interface DevboxGateResult {
  id?: string;
  status?: string;
  exit?: number | null;
  tests_failed?: number | null;
  tests_passed?: number | null;
  flag_text?: string | null;
  vs_main?: string | null;
  cached_from?: string | null;
}

export interface DevboxRun {
  name?: string;
  repo?: string;
  ref?: string;
  status?: string;
  started?: string | null;
  done?: string | null;
  gates?: DevboxGateResult[];
  infra?: string | null;
  negative_of?: string | null;
  summary?: string | null;
  ran_s?: number | null;
}

export interface DevboxLive {
  name?: string;
  repo?: string;
  ref?: string;
  gates?: string[];
  position?: number | null;
  queue?: string | null;
  started?: string | null;
}

export interface DevboxStatus {
  running?: DevboxLive[];
  queued?: { heavy?: DevboxLive[]; light?: DevboxLive[] };
  recent?: DevboxRun[];
}

const lc = (s: unknown): string => (typeof s === "string" ? s.toLowerCase() : "");
export const liveJobs = (d: DevboxStatus): DevboxLive[] => [
  ...(d.running ?? []),
  ...(d.queued?.heavy ?? []),
  ...(d.queued?.light ?? []),
];

/** The gate-line id prefix a spec answers to (`be-app-tsc pod-admin` → `be-app-tsc-pod-admin`). */
export function idPrefix(s: GateSpec): string {
  if (s.gate.startsWith("be-app-")) return `${s.gate}-${s.args[0] ?? ""}`;
  if (s.gate.startsWith("ci-")) return `${s.gate.slice(3)}-`;
  return s.gate;
}

const answers = (s: GateSpec, id: string): boolean => {
  const p = idPrefix(s);
  return p.endsWith("-") ? id.startsWith(p) : id === p || id.startsWith(`${p}-`);
};

/** A live job covers the plan when every word it needs is among the words that job was asked for. */
export function liveCovers(job: GateJob, x: DevboxLive): boolean {
  const words = (x.gates ?? []).map(String);
  return jobWords(job).every((w) => words.includes(w));
}

/**
 * A finished run covers the plan when each planned gate is answered by one of
 * its gate lines. Its test paths are not in the status (only ids): a gate id
 * says `be-file` ran, not WHICH files. So when the plan names paths, only a
 * run of this job's own name is trusted for them; another job at the same sha
 * with the same gates may have tested other files.
 */
export function runCovers(job: GateJob, r: DevboxRun): boolean {
  if (job.specs.some((s) => s.args.some((a) => a.includes("/"))) && r.name !== job.name) return false;
  const ids = (r.gates ?? []).filter((g) => g.status !== "skipped" && typeof g.id === "string").map((g) => g.id as string);
  return job.specs.every((s) => ids.some((id) => answers(s, id)));
}

const LIVE_STATES = new Set(["running", "queued", "waiting", "joined", "checking"]);
export const isFinished = (r: DevboxRun): boolean => !!r.status && !LIVE_STATES.has(r.status);

export type JobFind =
  | { kind: "live"; name: string; position: number | null; queue: string | null }
  | { kind: "done"; run: DevboxRun }
  | { kind: "none" };

/**
 * What the devbox holds for this job at this full sha: a live job to join
 * (same name first, then any job whose words cover ours), a finished run that
 * answers it, or nothing (queue it).
 */
export function findJob(d: DevboxStatus, job: GateJob, dir: string, sha: string): JobFind {
  const at = (x: { repo?: string; ref?: string }) => x.repo === dir && lc(x.ref) === sha;
  const live = liveJobs(d).filter((x) => at(x) && (x.name === job.name || liveCovers(job, x)));
  const l = live.find((x) => x.name === job.name) ?? live[0];
  if (l?.name) return { kind: "live", name: l.name, position: l.position ?? null, queue: l.queue ?? null };
  const done = (d.recent ?? []).find(
    (x) => at(x) && isFinished(x) && ["green", "red", "red-uncounted"].includes(x.status ?? "") && runCovers(job, x)
  );
  if (done) return { kind: "done", run: done };
  return { kind: "none" };
}

/** The run of `name` at `sha`, once it finished; the live entry while it runs. */
export function runOf(d: DevboxStatus, name: string, dir: string, sha: string): { live: DevboxLive | null; run: DevboxRun | null } {
  const at = (x: { repo?: string; ref?: string; name?: string }) => x.name === name && x.repo === dir && lc(x.ref) === sha;
  const live = liveJobs(d).find(at) ?? null;
  const run = (d.recent ?? []).find((x) => at(x) && isFinished(x)) ?? null;
  return { live, run };
}

/**
 * The negative control of the run `name`: a finished run the devbox marks as
 * that run's control (`negative_of`), at THIS negative ref, started no earlier
 * than the positive run it rides. A `<name>-neg` of another ref, of another
 * positive, or older than the positive is not this run's control.
 */
export function negRunOf(d: DevboxStatus, name: string, negRef: string, since: string | null | undefined): DevboxRun | null {
  const t0 = since ? Date.parse(since) : NaN;
  return (
    (d.recent ?? []).find(
      (x) =>
        x.negative_of === name &&
        x.ref === negRef &&
        isFinished(x) &&
        Number.isFinite(t0) &&
        !!x.started &&
        Date.parse(x.started) >= t0
    ) ?? null
  );
}

export type Verdict = "green" | "red" | "infra";

/** green, red, or not a verdict (INFRA, died, cancelled, refused, a run with no verdict). */
export function verdictOf(r: DevboxRun): Verdict {
  if (r.status === "green") return "green";
  if (r.status === "red" || r.status === "red-uncounted") return "red";
  return "infra";
}

/** One line per red gate, with the vs-main mark the devbox attributes it by. */
export function redLines(r: DevboxRun): string[] {
  return (r.gates ?? [])
    .filter((g) => g.status !== "green" && g.status !== "skipped")
    .map((g) => {
      const n = g.tests_failed != null ? ` ${g.tests_failed}/${(g.tests_passed ?? 0) + g.tests_failed} failed` : g.exit != null ? ` exit ${g.exit}` : "";
      const vs = g.vs_main ? ` [vs main: ${String(g.vs_main).split(" baseline")[0]}]` : "";
      const flag = g.flag_text ? ` ${String(g.flag_text).split("\n")[0].slice(0, 120)}` : "";
      return `${g.id ?? "?"}${n}${vs}${flag}`;
    });
}

/** Every red is main's too: not this change's (rule github-ci, guideline 1). */
export const redsAreMains = (r: DevboxRun): boolean => {
  const reds = (r.gates ?? []).filter((g) => g.status !== "green" && g.status !== "skipped");
  return reds.length > 0 && reds.every((g) => String(g.vs_main ?? "").startsWith("same-as-main"));
};

/** `OK lane synap-backend@1a2b3c4d · 3 gates (1 cached) · 33 tests`. */
export function verdictLine(r: DevboxRun, dir: string, sha: string): string {
  const gates = (r.gates ?? []).filter((g) => g.status !== "skipped");
  const tests = gates.reduce((n, g) => n + (g.tests_passed ?? 0) + (g.tests_failed ?? 0), 0);
  const cached = gates.filter((g) => g.cached_from).length;
  const v = verdictOf(r);
  const head = v === "green" ? "OK" : v === "red" ? "RED" : String(r.status ?? "unknown").toUpperCase();
  return `${head} ${r.name} ${dir}@${sha.slice(0, 8)} · ${gates.length} gates${cached ? ` (${cached} cached)` : ""}${tests ? ` · ${tests} tests` : ""}`;
}

// ── The PR ───────────────────────────────────────────────────────────────

export const SPLIT_RE = /^[ \t]*Split:[ \t]*(deploy-first|contract-first|revert-unit)\b/im;
export const DEPENDS_RE = /^[ \t]*Depends-On:[ \t]*\S+/im;
export const POD_SESSION_LINE_RE = /^[ \t]*Pod session:[ \t]*([0-9a-f-]{36})/im;

/**
 * Rule github-ci "One session, one PR": a second open PR of the same session
 * in the same repo needs `Split:` and `Depends-On:` in its body.
 */
export function secondPrRefusal(
  others: Array<{ number: number; headRefName?: string }>,
  body: string,
  session: string
): string | null {
  if (!others.length) return null;
  if (SPLIT_RE.test(body) && DEPENDS_RE.test(body)) return null;
  const list = others.map((p) => `#${p.number}${p.headRefName ? ` (${p.headRefName})` : ""}`).join(", ");
  return `session ${session.slice(0, 8)} already has an open PR here (${list}): one session opens one PR per repo. A second one needs --split <deploy-first|contract-first|revert-unit> and --depends-on <repo>#<first>, and opens only after the first has landed`;
}

export interface BodyInput {
  summary: string;
  session: string;
  gateLines: string[];
  dependsOn?: string[];
  companion?: string[];
  split?: string;
}

/** The PR body: the summary, the gate lines quoted, then the lines the bots read. */
export function prBody(b: BodyInput): string {
  const parts = [b.summary.trim()];
  if (b.gateLines.length) parts.push(["Gate (devbox, before the first push of this PR):", "", ...b.gateLines.map((l) => `    ${l}`)].join("\n"));
  const tail = [
    ...(b.split ? [`Split: ${b.split}`] : []),
    ...(b.dependsOn ?? []).map((d) => `Depends-On: ${d}`),
    ...(b.companion ?? []).map((c) => `Companion: ${c}`),
    `Pod session: ${b.session}`,
  ];
  parts.push(tail.join("\n"));
  return parts.filter(Boolean).join("\n\n") + "\n";
}

/** The PR number gh printed (`https://github.com/<o>/<r>/pull/<n>`), else null. */
export function prFromGhOutput(out: string): { number: number; url: string } | null {
  const m = out.match(/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/);
  return m ? { number: Number(m[1]), url: m[0] } : null;
}

// ── The session ──────────────────────────────────────────────────────────

export interface SessionOutcome {
  key?: string;
  label?: string;
  kind?: string;
  met?: boolean;
  state?: string;
  ref?: { url?: string } | null;
}

/** A per-PR key (`pr-backend-1700`), as rule work-units and ship's fallback write it: never a playbook's slot. */
const PER_PR_KEY_RE = /^pr-[a-z0-9._-]+-\d+$/;

/** A PR output the session's playbook declared (`pull-request`, or a slug of its label), filled or not. */
const isDeclaredPrSlot = (o: SessionOutcome): boolean =>
  !!o.key &&
  o.kind !== "fact" &&
  !PER_PR_KEY_RE.test(o.key) &&
  (o.kind === "pull_request" || o.key === "pull-request" || o.key.startsWith("pull-request-"));

/**
 * The output key the PR is recorded under, and whether it is the PR output
 * the session's playbook declared (finding 8f0ad192: Ship a change's is NOT
 * `pull-request`; it is a slug of its label). In order: the outcome already
 * holding this PR's url; the declared slot while it holds no PR yet (a slot
 * that holds another PR's url is that PR's, never reused); else
 * `pr-<repo>-<n>` (rule work-units). Only a declared slot is completed when
 * the PR opens; `pr-<repo>-<n>` is completed at the merge, never before.
 */
export function prOutputKey(outcomes: SessionOutcome[], repo: string, n: number, url: string): { key: string; declared: boolean } {
  const mine = outcomes.find((o) => o.ref?.url === url && o.key);
  if (mine?.key) return { key: mine.key, declared: isDeclaredPrSlot(mine) };
  const declared = outcomes.find((o) => isDeclaredPrSlot(o) && !o.met && !o.ref?.url);
  if (declared?.key) return { key: declared.key, declared: true };
  return { key: `pr-${repo}-${n}`, declared: false };
}

/**
 * The PRs of `repo` the session recorded and that are not met yet (open, as
 * far as the pod knows): the second-PR check reads them beside GitHub's body
 * search, which lags a new PR.
 */
export function recordedOpenPrs(outcomes: SessionOutcome[], repo: string): number[] {
  const of = (url: string): number | null => {
    const m = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/i);
    return m && m[1].toLowerCase() === SHIP_OWNER.toLowerCase() && m[2].toLowerCase() === repo.toLowerCase() ? Number(m[3]) : null;
  };
  return [
    ...new Set(
      outcomes
        .filter((o) => !o.met && o.kind !== "fact")
        .map((o) => of(o.ref?.url ?? ""))
        .filter((n): n is number => n !== null)
    ),
  ];
}

/** The dev fact a hold on this PR waits on (the pod lowercases the repo). */
export const prHoldRef = (repo: string, n: number): string => `pr:${SHIP_OWNER.toLowerCase()}/${repo}#${n}`;

/**
 * THE pause that waits on a dev fact (`pr:` / `main:` / `job:`, the pod's hold grammar, which judges the ref)
 * and asks the pod to wake the session's holder when it moves (`hold.wake`): `synap ship`'s hold and
 * `synap session wait-on`. `expectedStatus`: the move happens only from that status, so an existing hold is
 * never overwritten.
 */
export function waitOnHoldBody(ref: string, o: { reason: string; to?: string; expectedStatus?: string }): Record<string, unknown> {
  return {
    status: "paused",
    ...(o.expectedStatus ? { expectedStatus: o.expectedStatus } : {}),
    hold: { on: "external", ref, reason: o.reason, until: { moves: ref, ...(o.to ? { to: o.to } : {}) }, wake: true },
  };
}

/** Did the pod refuse `to: "settles"` (A3, backend#1697, not deployed yet)? */
export const settlesUnknown = (message: string): boolean => /hold\.until\.to/.test(message) && !/settles/.test(message);
