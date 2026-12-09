/**
 * `synap ship`: the step order and every refusal, with git, gh, ssh and the
 * pod faked (no process is spawned, nothing leaves the test). Each test reads
 * the CALLS the command made: a refusal must make no push, no PR, no devbox
 * queue and no pod write; the happy path must make them in the plan's order.
 */
import { describe, expect, it } from "vitest";
import { runShip, SHIP_EXIT, type RunResult, type ShipDeps, type ShipOptions } from "../src/commands/ship.js";

const SESSION = "e7ddc5a3-bf46-4a06-ac08-9c0d0473b988";
const OTHER = "11111111-2222-4333-8444-555555555555";
const SHA = "a".repeat(40);
const SHA2 = "c".repeat(40);
const TIP = "d".repeat(40);
const URL = "https://github.com/Synap-core/backend/pull/1700";
const PRIVATE = "https://github.com/Synap-core/app-bases.git";

type Status = Record<string, unknown>;
const empty: Status = { running: [], queued: { light: [], heavy: [] }, recent: [] };
const liveJob = (name: string, gates: string[], ref = SHA): Status => ({
  running: [{ name, repo: "synap-backend", ref, gates, position: 0 }],
  queued: { light: [], heavy: [] },
  recent: [],
});
const gateRes = (status: string) => [{ id: "be-file-api", status, tests_passed: 3, tests_failed: status === "red" ? 1 : 0, vs_main: status === "red" ? "NEW 1 not on main: x" : null }];
const doneRun = (name: string, status: string, more: Status[] = [], ref = SHA): Status => ({
  running: [],
  queued: { light: [], heavy: [] },
  recent: [
    ...more,
    { name, repo: "synap-backend", ref, status, started: "2026-12-08T04:00:00Z", done: "2026-12-08T04:05:00Z", gates: gateRes(status) },
  ],
});
const negRun = (name: string, status: string): Status => ({
  name: `${name}-neg`,
  repo: "synap-backend",
  ref: "negctl/feat/ship-it",
  status,
  started: "2026-12-08T04:05:30Z",
  negative_of: name,
  gates: gateRes(status === "red" ? "red" : status),
});

interface World {
  remote: string;
  branch: string | null;
  dirty: string;
  headTrailer: string;
  commitTrailer: string;
  remoteSha: string;
  pushUrl?: string;
  /** Remote shas not in HEAD's history (an is-ancestor of them against "HEAD" fails). */
  notAncestor: string[];
  /** Remote shas holding commits this clone lacks (not in any local history). */
  foreign: string[];
  openPr: Record<string, unknown> | null;
  /** Settled PRs of this branch (MERGED / CLOSED), beside the open one. */
  branchPrs: Array<Record<string, unknown>>;
  sessionPrs: Array<{ number: number; headRefName: string }>;
  basePrs: Array<Record<string, unknown>>;
  changed: string[];
  statuses: Status[];
  /** `gh pr view` answers in turn: the head GitHub shows (default: HEAD) and its rollup. */
  views: Array<{ head?: string; rollup: Array<Record<string, unknown>> }>;
  /** `gh run list --commit` answers in turn. */
  runLists: Array<Array<{ status: string }>>;
  /** Indexes of the status reads that fail (ssh exit 255). */
  statusFails: number[];
  bound?: string;
  env: Record<string, string | undefined>;
  session: { status: string; outcomes: { status: string; outcomes: Array<Record<string, unknown>> } };
  podRefusesSettles: boolean;
  sessionUnreadable?: boolean;
  /** The url `gh pr create` prints (default: backend#1700). */
  prUrl?: string;
  /** package.json at HEAD (null: none); default: one with a preflight script. */
  pkg?: string | null;
  /** What `pnpm preflight` answers (default: green). */
  preflight?: RunResult;
}

function makeWorld(over: Partial<World> = {}): World {
  return {
    remote: "git@github.com:Synap-core/backend.git",
    branch: "feat/ship-it",
    dirty: "",
    headTrailer: SESSION,
    commitTrailer: SESSION,
    remoteSha: "",
    notAncestor: [],
    foreign: [],
    openPr: null,
    branchPrs: [],
    sessionPrs: [],
    basePrs: [],
    changed: ["packages/api/src/x.ts", "packages/api/src/x.test.ts"],
    statuses: [empty, liveJob("ship-it", ["be-file", "packages/api/src/x.test.ts"]), doneRun("ship-it", "green")],
    views: [{ rollup: [] }],
    runLists: [[{ status: "completed" }]],
    statusFails: [],
    bound: SESSION,
    env: {},
    session: { status: "active", outcomes: { status: "ok", outcomes: [] } },
    podRefusesSettles: false,
    ...over,
  };
}

function harness(w: World) {
  const calls: string[] = [];
  const lines: string[] = [];
  const podWrites: Array<{ kind: string; body: unknown }> = [];
  let sha = SHA;
  let statusI = 0;
  let viewI = 0;
  let runI = 0;
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
  const fail = (stderr = "fail"): RunResult => ({ code: 1, stdout: "", stderr });

  const git = (a: string[]): RunResult => {
    const s = a.join(" ");
    if (s === "rev-parse --show-toplevel") return ok("/x");
    if (s === "config --get remote.origin.url") return ok(w.remote);
    if (a[0] === "symbolic-ref") return w.branch ? ok(w.branch) : fail("");
    if (s === "status --porcelain --untracked-files=no") return ok(w.dirty.split("\n").filter((l) => !l.startsWith("??")).join("\n"));
    if (a[0] === "fetch") return ok();
    if (s === "rev-parse HEAD") return ok(sha);
    if (a[0] === "log" && a[1] === "-1") return ok(w.headTrailer);
    if (a[0] === "merge-base" && a[1] === "--is-ancestor") {
      if (w.foreign.includes(a[2])) return fail("");
      return w.notAncestor.includes(a[2]) && a[3] === "HEAD" ? fail("") : ok();
    }
    if (a[0] === "merge-base") return ok(TIP);
    if (a[0] === "rev-list" && a[1] === "--count") return ok("3");
    if (a[0] === "rev-list") return ok("c1\nc2");
    if (a[0] === "log" && a[1].startsWith("--format=%H")) return ok(`c1\x1f${w.commitTrailer}\x1e\nc2\x1f${w.commitTrailer}\x1e`);
    if (a[0] === "log" && a[2] === "--format=%s") return ok("feat(x): ship it");
    if (a[0] === "log" && a[2] === "--format=- %s") return ok("- feat(x): ship it");
    if (a[0] === "diff") return ok(w.changed.join("\0"));
    if (a[0] === "ls-remote") return ok(w.remoteSha ? `${w.remoteSha}\trefs/heads/${w.branch}` : "");
    if (s === "remote get-url origin") return ok("git@github.com:Synap-core/backend.git");
    if (s === "remote get-url --push origin") return ok(w.pushUrl ?? "git@github.com:Synap-core/backend.git");
    if (a[0] === "cat-file") return ok();
    if (s === "show HEAD:package.json") {
      if (w.pkg === null) return { code: 128, stdout: "", stderr: "fatal: path 'package.json' does not exist in 'HEAD'" };
      return ok(w.pkg ?? JSON.stringify({ scripts: { preflight: "node scripts/preflight.mjs" } }));
    }
    if (a[0] === "rebase") {
      sha = SHA2;
      return ok();
    }
    if (a[0] === "push") return ok();
    throw new Error(`unexpected git ${s}`);
  };
  const gh = (a: string[]): RunResult => {
    if (a[0] === "pr" && a[1] === "list" && a.includes("--search")) return ok(JSON.stringify(w.sessionPrs));
    if (a[0] === "pr" && a[1] === "list" && a[a.indexOf("--head") + 1] === w.branch) {
      return ok(JSON.stringify([...(w.openPr ? [{ state: "OPEN", ...w.openPr }] : []), ...w.branchPrs]));
    }
    if (a[0] === "pr" && a[1] === "list") return ok(JSON.stringify(w.basePrs));
    if (a[0] === "pr" && a[1] === "create") return ok(`${w.prUrl ?? URL}\n`);
    if (a[0] === "pr" && a[1] === "view") {
      const v = w.views[Math.min(viewI++, w.views.length - 1)];
      return ok(JSON.stringify({ headRefOid: v.head ?? sha, statusCheckRollup: v.rollup }));
    }
    if (a[0] === "run" && a[1] === "list") return ok(JSON.stringify(w.runLists[Math.min(runI++, w.runLists.length - 1)]));
    if (a[0] === "pr" && (a[1] === "ready" || a[1] === "edit")) return ok();
    throw new Error(`unexpected gh ${a.join(" ")}`);
  };
  const ssh = (a: string[]): RunResult => {
    const cmd = a[a.length - 1];
    if (cmd.includes("devbox-status.py")) {
      const i = statusI++;
      if (w.statusFails.includes(i)) return { code: 255, stdout: "", stderr: "ssh: connect to host devbox: Connection timed out" };
      const k = i - w.statusFails.filter((f) => f < i).length;
      return ok(JSON.stringify(w.statuses[Math.min(k, w.statuses.length - 1)]));
    }
    if (cmd.includes("gate.sh")) return ok();
    throw new Error(`unexpected ssh ${cmd}`);
  };

  let now = 0;
  const deps: ShipDeps = {
    run: async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "pnpm") return w.preflight ?? ok("preflight: tier 0 ok, tier 1 ok");
      return cmd === "git" ? git(args) : cmd === "gh" ? gh(args) : ssh(args);
    },
    pod: {
      getSession: async () => {
        if (w.sessionUnreadable) throw new Error("Focus session x not found");
        return w.session as unknown as Record<string, unknown>;
      },
      patchSession: async (_id, body) => {
        const hold = (body as { hold?: { until?: { to?: string } } }).hold;
        if (hold && w.podRefusesSettles && hold.until?.to === "settles") {
          throw new Error('hold.until.to for "pr:" must be merged or closed or checks_failed or checks_green.');
        }
        podWrites.push({ kind: "patch", body });
        calls.push("pod patch");
        // The pod upserts outcomes by key: the session a later ship reads holds them.
        const outs = w.session.outcomes.outcomes;
        for (const o of (body as { outcomes?: Array<Record<string, unknown>> }).outcomes ?? []) {
          const i = outs.findIndex((x) => x.key === o.key);
          if (i >= 0) outs[i] = { ...outs[i], ...o };
          else outs.push({ met: false, ...o });
        }
        return { status: "updated" };
      },
      completeOutput: async (_id, key) => {
        for (const o of w.session.outcomes.outcomes) if (o.key === key) o.met = true;
        podWrites.push({ kind: "complete", body: key });
        calls.push(`pod complete ${key}`);
        return { ok: true, result: "completed" };
      },
    },
    env: w.env,
    boundSession: () => w.bound,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
    out: (l) => lines.push(l),
  };
  return { deps, calls, lines, podWrites };
}

async function ship(w: World, o: ShipOptions = {}) {
  const h = harness(w);
  const code = await runShip({ pollMs: 1000, ...o }, h.deps);
  const writes = h.calls.filter(
    (c) => /^git (push|rebase)/.test(c) || /^gh pr (create|ready|edit)/.test(c) || (c.startsWith("ssh") && c.includes("gate.sh")) || c.startsWith("pod ")
  );
  return { ...h, code, writes, out: h.lines.join("\n") };
}

const idx = (calls: string[], re: RegExp) => calls.findIndex((c) => re.test(c));

describe("synap ship refuses, with the reason, and writes nothing", () => {
  const cases: Array<[string, Partial<World>, ShipOptions, RegExp]> = [
    ["a dirty tree", { dirty: " M src/x.ts" }, {}, /uncommitted change/],
    ["being on main", { branch: "main" }, {}, /you are on main/],
    ["being on master", { branch: "master" }, {}, /you are on master/],
    ["a detached HEAD", { branch: null }, {}, /detached HEAD/],
    ["a branch that breaks <type>/<slug>", { branch: "lane-3" }, {}, /breaks <type>\/<slug>/],
    ["a negative-control branch", { branch: "negctl/feat/x" }, {}, /negative control/],
    ["no pod session", { headTrailer: "", bound: undefined }, {}, /no pod session/],
    ["no pod session in a private repo either", { remote: PRIVATE, headTrailer: "", bound: undefined }, {}, /no pod session/],
    ["a session that is not a uuid", {}, { session: "nope" }, /not a uuid/],
    // The trailer rules hold in a PRIVATE repo only (the devbox auto-revert reaches the session through them).
    ["a session other than HEAD's trailer (private repo)", { remote: PRIVATE }, { session: OTHER }, /one change, one session/],
    ["a commit with no Pod-Session trailer (private repo)", { remote: PRIVATE, commitTrailer: "" }, {}, /lack a Pod-Session trailer/],
    ["--merge", {}, { merge: true }, /never merges/],
    ["--admin", {}, { admin: true }, /refused: --admin: ship never merges/],
    ["--enqueue", {}, { enqueue: true }, /never enqueues/],
    ["--force", {}, { force: true }, /never rewrites a branch by force/],
    ["--no-verify", {}, { noVerify: true }, /pre-push hook runs/],
    ["HUSKY=0", { env: { HUSKY: "0" } }, {}, /HUSKY=0/],
    ["a repo ship does not know", { remote: "git@github.com:someone/else.git" }, {}, /not a Synap-core repo/],
    ["a second PR of the session without Split:", { sessionPrs: [{ number: 1600, headRefName: "feat/first" }] }, {}, /already has an open PR here \(#1600/],
    ["a push that would need --force", { remoteSha: "f".repeat(40), notAncestor: ["f".repeat(40)] }, {}, /never --force/],
    ["a push URL other than the fetch URL", { pushUrl: "git@evil.example:x.git" }, {}, /pushes only where it reads/],
    ["a test path gate.sh cannot take", {}, { test: ["-rf"] }, /starts with "-"/],
  ];
  for (const [what, world, opts, re] of cases) {
    it(what, async () => {
      const r = await ship(makeWorld(world), opts);
      expect(r.code).toBe(SHIP_EXIT.REFUSED);
      expect(r.out).toMatch(re);
      expect(r.out).toMatch(/^ship stop: refused: /m);
      expect(r.writes).toEqual([]);
    });
  }

  it("takes the bound session when HEAD names none", async () => {
    const r = await ship(makeWorld({ headTrailer: "", bound: SESSION }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.out).toContain(`session ${SESSION.slice(0, 8)}`);
  });

  it("a public repo reads no trailer: the session is --session, else the bound one, and goes in the PR body", async () => {
    const r = await ship(makeWorld({ headTrailer: OTHER, commitTrailer: "", bound: SESSION }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.some((c) => c.includes("trailers:key=Pod-Session"))).toBe(false);
    expect(r.calls.find((c) => c.startsWith("gh pr create"))).toContain(`Pod session: ${SESSION}`);
    const named = await ship(makeWorld({ headTrailer: "", commitTrailer: "", bound: SESSION }), { session: OTHER });
    expect(named.code).toBe(SHIP_EXIT.OK);
    expect(named.calls.find((c) => c.startsWith("gh pr create"))).toContain(`Pod session: ${OTHER}`);
  });

  it("a private repo takes HEAD's trailer when no session is named or bound", async () => {
    const r = await ship(makeWorld({ remote: PRIVATE, bound: undefined, changed: ["README.md"], statuses: [{ running: [], queued: {}, recent: [{ name: "ship-it", repo: "synap-app", ref: SHA, status: "green", gates: [{ id: "app-touched", status: "green" }] }] }] }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.out).toContain(`session ${SESSION.slice(0, 8)}`);
  });

  it("lets a second PR through with Split: and Depends-On:", async () => {
    const r = await ship(makeWorld({ sessionPrs: [{ number: 1600, headRefName: "feat/first" }] }), {
      split: "contract-first",
      dependsOn: ["backend#1600"],
    });
    expect(r.code).toBe(SHIP_EXIT.OK);
    const create = r.calls.find((c) => c.startsWith("gh pr create")) ?? "";
    expect(create).toContain("Split: contract-first");
    expect(create).toContain("Depends-On: backend#1600");
  });
});

describe("synap ship runs its steps in order", () => {
  it("pushes once, gates the exact sha, opens the PR ready on green, records it, holds the session", async () => {
    const r = await ship(makeWorld());
    expect(r.code).toBe(SHIP_EXIT.OK);
    const c = r.calls;
    const order = [
      idx(c, /^git fetch -q origin main$/),
      idx(c, /^pnpm --dir \/x preflight$/),
      idx(c, /^git push -q origin refs\/heads\/feat\/ship-it:refs\/heads\/feat\/ship-it$/),
      idx(c, /^ssh .*gate\.sh/),
      idx(c, /^gh pr create/),
      idx(c, /^pod patch/),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The gate queued at the full sha, with the session, on the smallest gate.
    const q = c.find((x) => x.startsWith("ssh") && x.includes("gate.sh")) ?? "";
    expect(q).toContain(`GATE_POD_SESSION='${SESSION}'`);
    expect(q).toContain(`'ship-it' 'synap-backend' '${SHA}' 'be-file' 'packages/api/src/x.test.ts'`);
    // One push, never to main, never forced.
    expect(c.filter((x) => x.startsWith("git push"))).toHaveLength(1);
    expect(c.some((x) => /--force|:refs\/heads\/main/.test(x))).toBe(false);
    // The PR: opened ready (the gate was green before it existed), the body names the session and quotes the gate.
    const create = c.find((x) => x.startsWith("gh pr create")) ?? "";
    expect(create).not.toContain("--draft");
    expect(create).toContain(`Pod session: ${SESSION}`);
    expect(create).toContain("~/wt/gate.sh ship-it synap-backend");
    expect(create).toContain("OK ship-it synap-backend@aaaaaaaa");
    // Record (pr-<repo>-<n> is completed at the merge, never at the open: rule work-units), then the hold that settles and wakes.
    expect(r.podWrites[0].body).toEqual({ outcomes: [{ key: "pr-backend-1700", kind: "pull_request", label: "backend#1700 feat(x): ship it", ref: { url: URL } }] });
    expect(r.podWrites.some((p) => p.kind === "complete")).toBe(false);
    expect(r.out).toMatch(/pr-backend-1700 recorded; complete it once the PR is merged, never before/);
    expect(r.podWrites[1].body).toMatchObject({
      status: "paused",
      expectedStatus: "active",
      hold: { until: { moves: "pr:synap-core/backend#1700", to: "settles" }, wake: true },
    });
    // One status line per step, in order.
    const steps = r.lines.map((l) => l.match(/^ship (\w+):/)?.[1]).filter(Boolean);
    const firsts = [...new Set(steps)];
    expect(firsts).toEqual(["refuse", "base", "push", "gate", "pr", "ready", "record", "hold", "done"]);
  });

  it("records under the PR output the playbook declared", async () => {
    const w = makeWorld();
    w.session.outcomes.outcomes = [
      { key: "pr-opened", kind: "fact", met: false },
      { key: "pull-request-outcome-pr-repo-number-ref-its-url", kind: "pull_request", met: false },
    ];
    const r = await ship(w);
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.podWrites[1]).toEqual({ kind: "complete", body: "pull-request-outcome-pr-repo-number-ref-its-url" });
    expect(r.podWrites.filter((p) => p.kind === "complete")).toHaveLength(1);
  });

  it("falls back to checks_failed when the pod does not take settles, and says so", async () => {
    const r = await ship(makeWorld({ podRefusesSettles: true }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.podWrites[1].body).toMatchObject({ hold: { until: { to: "checks_failed" } } });
    expect(r.out).toMatch(/does not take "settles" yet/);
  });

  it("joins a job already queued for that sha instead of queueing it again", async () => {
    const r = await ship(
      makeWorld({ statuses: [liveJob("someone-else", ["be-file", "packages/api/src/x.test.ts"]), doneRun("someone-else", "green")] })
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.some((c) => c.startsWith("ssh") && c.includes("gate.sh"))).toBe(false);
    expect(r.out).toMatch(/joins someone-else/);
  });

  it("reuses a finished run at that sha", async () => {
    const r = await ship(makeWorld({ statuses: [doneRun("ship-it", "green")] }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.some((c) => c.startsWith("ssh") && c.includes("gate.sh"))).toBe(false);
    expect(r.out).toMatch(/answered by ship-it/);
  });

  it("stops on a red gate: no PR, no ready, no pod write", async () => {
    const r = await ship(makeWorld({ statuses: [empty, doneRun("ship-it", "red")] }));
    expect(r.code).toBe(SHIP_EXIT.PROBLEM);
    expect(r.out).toMatch(/be-file-api 1\/4 failed \[vs main: NEW 1 not on main: x\]/);
    expect(r.calls.some((c) => /^gh pr (create|ready)/.test(c) || c.startsWith("pod "))).toBe(false);
  });

  it("stops on INFRA without calling it red", async () => {
    const infra = doneRun("ship-it", "infra");
    (infra.recent as Array<Record<string, unknown>>)[0].infra = "install exit=1";
    const r = await ship(makeWorld({ statuses: [empty, infra] }));
    expect(r.code).toBe(SHIP_EXIT.INFRA);
    expect(r.out).toMatch(/INFRA, not a verdict/);
    expect(r.calls.some((c) => c.startsWith("gh pr create"))).toBe(false);
  });

  it("rides the negative control on the job and needs it red", async () => {
    const neg = "negctl/feat/ship-it";
    const good = await ship(makeWorld({ statuses: [empty, doneRun("ship-it", "green", [negRun("ship-it", "red")])] }), { negRef: neg });
    expect(good.code).toBe(SHIP_EXIT.OK);
    expect(good.calls.find((c) => c.includes("gate.sh"))).toContain(`NEG_REF='${neg}'`);
    expect(good.calls.find((c) => c.startsWith("gh pr create"))).toContain("negative control ship-it-neg at negctl/feat/ship-it: RED (good)");

    const bad = await ship(makeWorld({ statuses: [empty, doneRun("ship-it", "green", [negRun("ship-it", "green")])] }), { negRef: neg });
    expect(bad.code).toBe(SHIP_EXIT.PROBLEM);
    expect(bad.out).toMatch(/negative control went green/);
    expect(bad.calls.some((c) => c.startsWith("gh pr create"))).toBe(false);
  });

  it("with --no-wait queues and exits 4", async () => {
    const r = await ship(makeWorld(), { wait: false });
    expect(r.code).toBe(SHIP_EXIT.WAITING);
    expect(r.calls.some((c) => c.includes("gate.sh"))).toBe(true);
    expect(r.calls.some((c) => c.startsWith("gh pr create"))).toBe(false);
  });

  it("stops waiting at the timeout with exit 4", async () => {
    const r = await ship(makeWorld({ statuses: [empty, liveJob("ship-it", ["be-file", "packages/api/src/x.test.ts"])] }), { gateTimeoutMs: 5000 });
    expect(r.code).toBe(SHIP_EXIT.WAITING);
    expect(r.out).toMatch(/still running/);
  });

  it("--draft opens a draft and does not hold", async () => {
    const r = await ship(makeWorld(), { draft: true });
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.find((c) => c.startsWith("gh pr create"))).toContain("--draft");
    expect(r.podWrites.some((p) => (p.body as { hold?: unknown }).hold)).toBe(false);
    expect(r.out).toMatch(/hold: none: #1700 is a draft/);
  });

  it("marks an open draft ready only after its running CI finished", async () => {
    const r = await ship(
      makeWorld({
        openPr: { number: 1700, url: URL, isDraft: true, baseRefName: "main", title: "feat(x): ship it" },
        remoteSha: SHA,
        views: [{ rollup: [{ name: "Release gate", status: "IN_PROGRESS" }] }, { rollup: [{ name: "Release gate", status: "COMPLETED" }] }],
      })
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    const views = r.calls.map((c, i) => (c.startsWith("gh pr view") ? i : -1)).filter((i) => i >= 0);
    const ready = idx(r.calls, /^gh pr ready 1700/);
    expect(views).toHaveLength(2);
    expect(ready).toBeGreaterThan(views[1]);
    expect(r.calls.some((c) => c.startsWith("git push"))).toBe(false); // already at the sha
    expect(r.out).toMatch(/marking ready now would cancel it/);
  });

  it("leaves a ready PR to its CI: no devbox gate, no ready", async () => {
    const r = await ship(makeWorld({ openPr: { number: 1700, url: URL, isDraft: false, baseRefName: "main" } }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.some((c) => c.includes("devbox-status") || c.includes("gate.sh"))).toBe(false);
    expect(r.calls.some((c) => c.startsWith("gh pr ready"))).toBe(false);
    expect(r.out).toMatch(/its CI answers/);
  });

  it("follows a squash-merged base: rebase --onto main, retarget, push with a lease on the sha it read", async () => {
    const old = "f".repeat(40);
    const r = await ship(
      makeWorld({
        openPr: { number: 1700, url: URL, isDraft: true, baseRefName: "feat/base", title: "t" },
        basePrs: [{ number: 1690, state: "MERGED", mergedAt: "2026-12-07T10:00:00Z", headRefOid: TIP }],
        remoteSha: old,
        notAncestor: [old],
        statuses: [empty, doneRun("ship-it", "green", [], SHA2)],
      })
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    const c = r.calls;
    const rebase = idx(c, new RegExp(`^git rebase --onto origin/main ${TIP}$`));
    const edit = idx(c, /^gh pr edit 1700 -R Synap-core\/backend --base main$/);
    const push = idx(c, /^git push/);
    expect(rebase).toBeGreaterThan(-1);
    expect(edit).toBeGreaterThan(rebase);
    expect(push).toBeGreaterThan(edit);
    expect(c[push]).toBe(`git push -q --force-with-lease=refs/heads/feat/ship-it:${old} origin refs/heads/feat/ship-it:refs/heads/feat/ship-it`);
    // The gate runs at the REBASED sha.
    expect(c.find((x) => x.includes("gate.sh"))).toContain(`'${SHA2}'`);
  });

  it("a private repo ends at the gate and prints the land line; it never pushes to main", async () => {
    const r = await ship(
      makeWorld({
        remote: "https://github.com/Synap-core/app-bases.git",
        changed: ["packages/web/src/a.tsx", "packages/web/src/a.test.tsx"],
        statuses: [empty, { ...doneRun("ship-it", "green"), recent: [{ name: "ship-it", repo: "synap-app", ref: SHA, status: "green", gates: [{ id: "app-tsc-web", status: "green" }, { id: "app-file", status: "green" }] }] }],
      })
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.find((c) => c.includes("gate.sh"))).toContain("'app-tsc-web' 'app-file' 'packages/web/src/a.test.tsx'");
    expect(r.out).toContain(`git push origin ${SHA}:main`);
    expect(r.calls.some((c) => c.startsWith("gh pr") || c.startsWith("pod "))).toBe(false);
    expect(r.calls.filter((c) => c.startsWith("git push"))).toEqual(["git push -q origin refs/heads/feat/ship-it:refs/heads/feat/ship-it"]);
  });
});

describe("synap ship --dry-run", () => {
  it("prints the plan and makes no write: no push, queue, PR, ready, rebase or pod write", async () => {
    const r = await ship(makeWorld(), { dryRun: true });
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.writes).toEqual([]);
    expect(r.out).toMatch(/ship push: would run git push -q origin refs\/heads\/feat\/ship-it/);
    expect(r.out).toMatch(/ship gate: would queue ~\/wt\/gate\.sh ship-it synap-backend a{40} be-file packages\/api\/src\/x\.test\.ts/);
    expect(r.out).toMatch(/ship pr: would open a ready PR "feat\(x\): ship it" into main/);
    expect(r.out).toMatch(/\| Pod session: e7ddc5a3/);
    expect(r.out).toMatch(/ship hold: would hold session/);
  });

  it("prints the base follow without rebasing", async () => {
    const old = "f".repeat(40);
    const r = await ship(
      makeWorld({
        openPr: { number: 1700, url: URL, isDraft: true, baseRefName: "feat/base", title: "t" },
        basePrs: [{ number: 1690, state: "MERGED", mergedAt: "2026-12-07T10:00:00Z", headRefOid: TIP }],
        remoteSha: old,
        notAncestor: [old],
      }),
      { dryRun: true }
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.writes).toEqual([]);
    expect(r.out).toMatch(/would run git rebase --onto origin\/main dddddddd/);
    expect(r.out).toMatch(/would run gh pr edit 1700 --base main/);
    expect(r.out).toMatch(/would run git push -q --force-with-lease=/);
    expect(r.out).toMatch(/would run gh pr ready 1700/);
    expect(r.out).toMatch(/would hold session e7ddc5a3 until pr:synap-core\/backend#1700 settles/);
  });

  it("an unreadable session is said, not a stop, and still writes nothing", async () => {
    const r = await ship(
      makeWorld({ openPr: { number: 1700, url: URL, isDraft: true, baseRefName: "main", title: "t" }, sessionUnreadable: true }),
      { dryRun: true }
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.writes).toEqual([]);
    expect(r.out).toMatch(/unread \(Focus session x not found\): a real run stops here/);
    // …while the real run stops on it.
    const real = await ship(makeWorld({ openPr: { number: 1700, url: URL, isDraft: true, baseRefName: "main", title: "t" }, sessionUnreadable: true }));
    expect(real.code).toBe(SHIP_EXIT.PROBLEM);
    expect(real.out).toMatch(/could not be read/);
  });

  it("still refuses what it would refuse for real", async () => {
    const r = await ship(makeWorld({ dirty: " M src/x.ts" }), { dryRun: true });
    expect(r.code).toBe(SHIP_EXIT.REFUSED);
    expect(r.writes).toEqual([]);
  });
});

describe("synap ship: the review round (#139)", () => {
  const draft = { number: 1700, url: URL, isDraft: true, baseRefName: "main", title: "t" };
  const followed = {
    openPr: { ...draft, baseRefName: "feat/base" },
    basePrs: [{ number: 1690, state: "MERGED", mergedAt: "2026-12-07T10:00:00Z", headRefOid: TIP }],
  };

  it("never follows a merged base over a peer's commits: origin holds what this clone lacks → refused, nothing rewritten", async () => {
    const peer = "e".repeat(40);
    const r = await ship(makeWorld({ ...followed, remoteSha: peer, foreign: [peer] }));
    expect(r.code).toBe(SHIP_EXIT.REFUSED);
    expect(r.out).toMatch(/holds commits this clone lacks/);
    expect(r.writes).toEqual([]);
  });

  it("a re-run after the base was followed rebases nothing", async () => {
    const r = await ship(makeWorld({ ...followed, notAncestor: [TIP], remoteSha: SHA }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.some((c) => c.startsWith("git rebase"))).toBe(false);
    expect(r.calls.some((c) => c.startsWith("git push"))).toBe(false);
    expect(r.out).toMatch(/already followed, nothing to rebase/);
  });

  it("after its own push, waits until GitHub shows THIS head and its draft run ended before ready", async () => {
    const r = await ship(
      makeWorld({
        openPr: draft,
        views: [{ head: "9".repeat(40), rollup: [{ name: "Release gate", status: "COMPLETED" }] }, { rollup: [] }, { rollup: [] }],
        runLists: [[], [{ status: "in_progress" }], [{ status: "completed" }]],
      })
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    const views = r.calls.map((c, i) => (c.startsWith("gh pr view") ? i : -1)).filter((i) => i >= 0);
    expect(views).toHaveLength(3);
    expect(idx(r.calls, /^gh pr ready 1700/)).toBeGreaterThan(views[2]);
    expect(r.out).toMatch(/GitHub still shows head 99999999/);
  });

  it("after its own push, waits for the draft run of this head to exist", async () => {
    const r = await ship(makeWorld({ openPr: draft, runLists: [[], [{ status: "completed" }]] }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.out).toMatch(/has not started yet/);
    expect(r.calls.filter((c) => c.startsWith("gh run list"))).toHaveLength(2);
  });

  const NEG = "negctl/feat/ship-it";
  it("a cached run with no negative control is queued again with NEG_REF, never opened as proven", async () => {
    const r = await ship(makeWorld({ statuses: [doneRun("ship-it", "green"), doneRun("ship-it", "green", [negRun("ship-it", "red")])] }), { negRef: NEG });
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.find((c) => c.startsWith("ssh") && c.includes("gate.sh"))).toContain(`NEG_REF='${NEG}'`);
    expect(r.out).toMatch(/no negative control at negctl\/feat\/ship-it: queued again with it/);

    const never = await ship(makeWorld({ statuses: [doneRun("ship-it", "green")] }), { negRef: NEG, gateTimeoutMs: 5000 });
    expect(never.code).toBe(SHIP_EXIT.WAITING);
    expect(never.calls.some((c) => c.startsWith("gh pr create"))).toBe(false);
  });

  it("a job of someone else is not joined when the negative control must ride it", async () => {
    const r = await ship(
      makeWorld({ statuses: [liveJob("someone-else", ["be-file", "packages/api/src/x.test.ts"]), doneRun("ship-it", "green", [negRun("ship-it", "red")])] }),
      { negRef: NEG }
    );
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.find((c) => c.startsWith("ssh") && c.includes("gate.sh"))).toContain("'ship-it'");
  });

  it("a stale -neg run is not this run's control: another ref, another positive, or older than the positive", async () => {
    const stale = [
      { ...negRun("ship-it", "red"), ref: "negctl/other" },
      { ...negRun("ship-it", "red"), negative_of: "other" },
      { ...negRun("ship-it", "red"), started: "2026-12-08T03:00:00Z" },
    ];
    for (const n of stale) {
      const r = await ship(makeWorld({ statuses: [empty, doneRun("ship-it", "green", [n])] }), { negRef: NEG, gateTimeoutMs: 5000 });
      expect(r.code).toBe(SHIP_EXIT.WAITING);
      expect(r.calls.some((c) => c.startsWith("gh pr create"))).toBe(false);
    }
  });

  it("a re-run after the PR merged says so and stops: no gate, no new PR", async () => {
    const r = await ship(makeWorld({ remoteSha: SHA, branchPrs: [{ number: 1700, url: URL, state: "MERGED", headRefOid: SHA }] }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.out).toMatch(/#1700 already merged/);
    expect(r.writes).toEqual([]);
    expect(r.calls.some((c) => c.includes("devbox-status"))).toBe(false);
  });

  it("a re-run after the PR was closed unmerged is refused: no gate, no new PR", async () => {
    const r = await ship(makeWorld({ remoteSha: SHA, branchPrs: [{ number: 1700, url: URL, state: "CLOSED", headRefOid: SHA }] }));
    expect(r.code).toBe(SHIP_EXIT.REFUSED);
    expect(r.out).toMatch(/#1700 was closed unmerged/);
    expect(r.writes).toEqual([]);
  });

  it("a merged PR of an older head does not stop new work on the branch", async () => {
    const r = await ship(makeWorld({ branchPrs: [{ number: 1600, url: URL, state: "MERGED", headRefOid: "1".repeat(40) }] }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.some((c) => c.startsWith("gh pr create"))).toBe(true);
  });

  it("never overwrites a hold: a paused session is left as it is", async () => {
    const w = makeWorld();
    w.session.status = "paused";
    const r = await ship(w);
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.podWrites.some((p) => (p.body as { hold?: unknown }).hold)).toBe(false);
    expect(r.out).toMatch(/already paused; its hold is left as it is/);
  });

  it("untracked files do not make the tree dirty", async () => {
    const r = await ship(makeWorld({ dirty: "?? stray.log\n?? .scratch/" }));
    expect(r.code).toBe(SHIP_EXIT.OK);
  });

  it("one failed status read while waiting is retried, not INFRA", async () => {
    const r = await ship(makeWorld({ statusFails: [1] }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.out).toMatch(/did not answer .*trying again/);
    const dead = await ship(makeWorld({ statusFails: [1, 2, 3] }));
    expect(dead.code).toBe(SHIP_EXIT.INFRA);
  });

  it("ends ssh's options before the host", async () => {
    const r = await ship(makeWorld(), { host: "-oProxyCommand=x" });
    const q = r.calls.find((c) => c.startsWith("ssh")) ?? "";
    expect(q).toContain(" -- -oProxyCommand=x ");
  });

  it("a PR the session recorded on the pod counts as its open PR (GitHub search lags)", async () => {
    const w = makeWorld();
    w.session.outcomes.outcomes = [{ key: "pr-backend-1650", kind: "pull_request", met: false, ref: { url: "https://github.com/Synap-core/backend/pull/1650" } }];
    const r = await ship(w);
    expect(r.code).toBe(SHIP_EXIT.REFUSED);
    expect(r.out).toMatch(/#1650 \(recorded on the session\)/);
    expect(r.writes).toEqual([]);
  });
});

describe("synap ship: the second review round (#139 review)", () => {
  const CLI = "git@github.com:Synap-core/synap-cli.git";
  const CLI_URL = "https://github.com/Synap-core/synap-cli/pull/140";

  it("two repos, one session: the backend PR keeps its outcome; the synap-cli PR gets its own, never the backend's key", async () => {
    const w = makeWorld();
    const be = await ship(w);
    expect(be.code).toBe(SHIP_EXIT.OK);
    const cli = await ship({ ...w, remote: CLI, changed: ["src/a.ts"], prUrl: CLI_URL });
    expect(cli.code).toBe(SHIP_EXIT.OK);
    expect(cli.podWrites[0].body).toMatchObject({ outcomes: [{ key: "pr-synap-cli-140", ref: { url: CLI_URL } }] });
    const outs = w.session.outcomes.outcomes;
    expect(outs.map((o) => o.key)).toEqual(["pr-backend-1700", "pr-synap-cli-140"]);
    expect(outs[0].ref).toEqual({ url: URL });
  });

  it("a hand-recorded pr-<repo>-<n> of another repo is never taken as the PR slot", async () => {
    const w = makeWorld({ remote: CLI, changed: ["src/a.ts"], prUrl: CLI_URL });
    w.session.outcomes.outcomes = [{ key: "pr-backend-1650", kind: "pull_request", met: false, ref: { url: "https://github.com/Synap-core/backend/pull/1650" } }];
    const r = await ship(w);
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(w.session.outcomes.outcomes.map((o) => [o.key, (o.ref as { url: string }).url])).toEqual([
      ["pr-backend-1650", "https://github.com/Synap-core/backend/pull/1650"],
      ["pr-synap-cli-140", CLI_URL],
    ]);
  });

  it("a declared PR slot filled by one repo's PR is not reused by another repo's", async () => {
    const w = makeWorld();
    w.session.outcomes.outcomes = [{ key: "pull-request", kind: "pull_request", met: false }];
    const be = await ship(w);
    expect(be.podWrites.filter((p) => p.kind === "complete")).toEqual([{ kind: "complete", body: "pull-request" }]);
    const cli = await ship({ ...w, remote: CLI, changed: ["src/a.ts"], prUrl: CLI_URL });
    expect(cli.code).toBe(SHIP_EXIT.OK);
    expect(cli.podWrites.some((p) => p.kind === "complete")).toBe(false);
    expect(w.session.outcomes.outcomes.map((o) => [o.key, (o.ref as { url: string }).url])).toEqual([
      ["pull-request", URL],
      ["pr-synap-cli-140", CLI_URL],
    ]);
  });

  it("a second ship of the same session in the same repo sees the PR the first one recorded (GitHub search lags)", async () => {
    const w = makeWorld();
    expect((await ship(w)).code).toBe(SHIP_EXIT.OK);
    const second = await ship({ ...w, branch: "feat/second" });
    expect(second.code).toBe(SHIP_EXIT.REFUSED);
    expect(second.out).toMatch(/#1700 \(recorded on the session\)/);
    expect(second.writes).toEqual([]);
  });
});

describe("synap ship runs pnpm preflight before it pushes (rule github-ci, Do 6)", () => {
  it("a red preflight refuses the push with the end of its output: no push, no gate, no PR", async () => {
    const r = await ship(makeWorld({ preflight: { code: 1, stdout: "tier 0: ok\ntier 1: prettier: 2 files differ\n  packages/api/src/x.ts", stderr: "" } }));
    expect(r.code).toBe(SHIP_EXIT.REFUSED);
    expect(r.out).toMatch(/refused: pnpm preflight is red \(exit 1\)/);
    expect(r.out).toMatch(/\| tier 1: prettier: 2 files differ/);
    expect(r.writes).toEqual([]);
  });

  it("a repo with no preflight script runs none, and says so", async () => {
    const r = await ship(makeWorld({ pkg: JSON.stringify({ scripts: { test: "vitest run" } }) }));
    expect(r.code).toBe(SHIP_EXIT.OK);
    expect(r.calls.some((c) => c.startsWith("pnpm"))).toBe(false);
    expect(r.out).toMatch(/no preflight script in backend: none to run/);
    const none = await ship(makeWorld({ pkg: null }));
    expect(none.code).toBe(SHIP_EXIT.OK);
    expect(none.calls.some((c) => c.startsWith("pnpm"))).toBe(false);
  });

  it("a package.json that is not JSON stops: it cannot tell, so it does not push", async () => {
    const r = await ship(makeWorld({ pkg: "{ nope" }));
    expect(r.code).toBe(SHIP_EXIT.PROBLEM);
    expect(r.out).toMatch(/package\.json at HEAD is not JSON/);
    expect(r.writes).toEqual([]);
  });

  it("no push, no preflight; --dry-run prints it and runs nothing", async () => {
    const r = await ship(makeWorld({ remoteSha: SHA }));
    expect(r.calls.some((c) => c.startsWith("pnpm"))).toBe(false);
    const dry = await ship(makeWorld(), { dryRun: true });
    expect(dry.calls.some((c) => c.startsWith("pnpm"))).toBe(false);
    expect(dry.out).toMatch(/ship push: would run pnpm --dir \/x preflight before the push/);
  });
});
