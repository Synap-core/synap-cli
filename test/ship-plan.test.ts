/**
 * `synap ship`'s pure rules: which gate answers a diff, when a devbox run
 * covers it, the PR output key, the second-PR refusal and the hold fallback.
 */
import { describe, expect, it } from "vitest";
import {
  findJob,
  gateLine,
  planGates,
  prBody,
  prOutputKey,
  queueCommand,
  repoFromRemote,
  runCovers,
  secondPrRefusal,
  settlesUnknown,
  type RepoInfo,
} from "../src/lib/ship/plan.js";

const backend = repoFromRemote("git@github.com:Synap-core/backend.git") as RepoInfo;
const appBases = repoFromRemote("https://github.com/Synap-core/app-bases") as RepoInfo;
const SHA = "b".repeat(40);

describe("repoFromRemote", () => {
  it("knows the Synap-core repos and their class", () => {
    expect(backend).toMatchObject({ name: "backend", dir: "synap-backend", cls: "public", landing: "main" });
    expect(appBases).toMatchObject({ dir: "synap-app", cls: "private" });
    expect(repoFromRemote("https://x-token@github.com/Synap-core/synap-bridge.git")).toMatchObject({ landing: "master" });
    expect(repoFromRemote("git@github.com:other/backend.git")).toBeNull();
  });
});

describe("planGates: the smallest standard gate", () => {
  it("backend: changed tests → be-file; apps/<app> → be-app-tsc/file/tripwires; packages/types → a heavy -h job", () => {
    const p = planGates(
      backend,
      [
        "packages/api/src/a.ts",
        "packages/api/src/a.test.ts",
        "apps/pod-admin/app/(admin)/display/_lib/kind-looks.ts",
        "apps/pod-admin/app/(admin)/display/_lib/kind-looks.test.ts",
        "packages/types/src/x.ts",
      ],
      ["packages/api/src/derived.test.ts"],
      "lane"
    );
    expect(p.jobs).toEqual([
      {
        name: "lane",
        neg: true,
        specs: [
          { gate: "be-file", args: ["packages/api/src/a.test.ts", "packages/api/src/derived.test.ts"] },
          { gate: "be-app-tsc", args: ["pod-admin"] },
          { gate: "be-app-file", args: ["pod-admin", "apps/pod-admin/app/(admin)/display/_lib/kind-looks.test.ts"] },
          { gate: "be-app-tripwires", args: ["pod-admin"] },
        ],
      },
      { name: "lane-h", neg: false, specs: [{ gate: "be-types", args: [] }] },
    ]);
  });

  it("backend with no test, app or types file: none, the PR's CI answers", () => {
    const p = planGates(backend, ["packages/api/src/a.ts"], [], "lane");
    expect(p.jobs).toEqual([]);
    expect(p.notes.join()).toMatch(/PR's CI answers/);
  });

  it("app-bases: one typecheck per touched layer plus app-file; else app-touched", () => {
    expect(planGates(appBases, ["packages/hooks/src/a.ts", "packages/web/src/b.test.tsx"], [], "l").jobs[0].specs).toEqual([
      { gate: "app-tsc-hooks", args: [] },
      { gate: "app-tsc-web", args: [] },
      { gate: "app-file", args: ["packages/web/src/b.test.tsx"] },
    ]);
    expect(planGates(appBases, ["README.md"], [], "l").jobs[0].specs).toEqual([{ gate: "app-touched", args: [] }]);
  });

  it("synap-cli: no devbox gate", () => {
    const cli = repoFromRemote("git@github.com:Synap-core/synap-cli.git") as RepoInfo;
    expect(planGates(cli, ["src/a.test.ts"], [], "l").jobs).toEqual([]);
  });
});

describe("the gate.sh call over ssh", () => {
  const job = planGates(backend, ["apps/pod-admin/app/(admin)/x.test.ts"], [], "lane").jobs[0];
  it("quotes each word, so a path with parentheses passes (finding b21a31ca)", () => {
    const cmd = queueCommand(job, "synap-backend", SHA, "e7ddc5a3-bf46-4a06-ac08-9c0d0473b988", "negctl/feat/x");
    expect(cmd).toBe(
      `GATE_POD_SESSION='e7ddc5a3-bf46-4a06-ac08-9c0d0473b988' NEG_REF='negctl/feat/x' setsid -f nohup ~/wt/gate.sh 'lane' 'synap-backend' '${SHA}' 'be-app-tsc' 'pod-admin' 'be-app-file' 'pod-admin' 'apps/pod-admin/app/(admin)/x.test.ts' 'be-app-tripwires' 'pod-admin' > ~/wt/lane.out 2>&1 < /dev/null`
    );
    expect(gateLine(job, "synap-backend", SHA)).toContain("'apps/pod-admin/app/(admin)/x.test.ts'");
  });
});

describe("a devbox run covers the plan", () => {
  const job = planGates(backend, ["packages/api/a.test.ts", "apps/pod-admin/x.test.ts"], [], "lane").jobs[0];
  const ids = ["be-file-api", "be-app-tsc-pod-admin", "be-app-file-pod-admin", "be-app-tripwires-pod-admin-pkg-api"];
  it("when each planned gate is answered by a gate line (be-app ids carry the app)", () => {
    expect(runCovers(job, { name: "lane", gates: ids.map((id) => ({ id, status: "green" })) })).toBe(true);
    expect(runCovers(job, { name: "lane", gates: ids.slice(0, 3).map((id) => ({ id, status: "green" })) })).toBe(false);
    expect(runCovers(job, { name: "lane", gates: ids.map((id) => ({ id: id.replace("pod-admin", "other"), status: "green" })) })).toBe(false);
  });
  it("a run of another job name is not trusted for test paths: its gate ids do not say which files it ran", () => {
    const run = { name: "someone-else", repo: "synap-backend", ref: SHA, status: "green", gates: ids.map((id) => ({ id, status: "green" })) };
    expect(runCovers(job, run)).toBe(false);
    expect(runCovers(job, { ...run, name: "lane" })).toBe(true);
    expect(findJob({ recent: [run] }, job, "synap-backend", SHA).kind).toBe("none");
    // A plan with no path (a typecheck of an app) is answered by any run at that sha.
    const tsc = planGates(backend, ["apps/pod-admin/a.ts"], [], "lane").jobs[0];
    expect(runCovers(tsc, { ...run, gates: [{ id: "be-app-tsc-pod-admin", status: "green" }, { id: "be-app-tripwires-pod-admin", status: "green" }] })).toBe(true);
  });
  it("only at the same repo and full sha", () => {
    const run = { name: "lane", repo: "synap-backend", ref: SHA, status: "green", gates: ids.map((id) => ({ id, status: "green" })) };
    expect(findJob({ recent: [run] }, job, "synap-backend", SHA).kind).toBe("done");
    expect(findJob({ recent: [{ ...run, ref: "c".repeat(40) }] }, job, "synap-backend", SHA).kind).toBe("none");
    expect(findJob({ recent: [{ ...run, status: "infra" }] }, job, "synap-backend", SHA).kind).toBe("none");
  });
});

describe("the PR", () => {
  it("one session, one PR: a second needs Split: and Depends-On:", () => {
    const others = [{ number: 1600, headRefName: "feat/a" }];
    const s = "e7ddc5a3-bf46-4a06-ac08-9c0d0473b988";
    expect(secondPrRefusal([], "", s)).toBeNull();
    expect(secondPrRefusal(others, prBody({ summary: "", session: s, gateLines: [] }), s)).toMatch(/#1600/);
    expect(secondPrRefusal(others, prBody({ summary: "", session: s, gateLines: [], split: "deploy-first" }), s)).toMatch(/#1600/);
    expect(secondPrRefusal(others, prBody({ summary: "", session: s, gateLines: [], split: "deploy-first", dependsOn: ["backend#1600"] }), s)).toBeNull();
  });

  it("records under the declared PR output, else pr-<repo>-<n>", () => {
    const url = "https://github.com/Synap-core/backend/pull/9";
    expect(prOutputKey([], "backend", 9, url)).toEqual({ key: "pr-backend-9", declared: false });
    expect(prOutputKey([{ key: "pull-request", kind: "output" }], "backend", 9, url)).toEqual({ key: "pull-request", declared: true });
    expect(prOutputKey([{ key: "pull-request-outcome-pr-repo-number-ref-its-url", kind: "pull_request" }], "backend", 9, url).key).toBe(
      "pull-request-outcome-pr-repo-number-ref-its-url"
    );
    expect(prOutputKey([{ key: "pr-opened", kind: "fact" }], "backend", 9, url).key).toBe("pr-backend-9");
    expect(prOutputKey([{ key: "mine", ref: { url } }], "backend", 9, url).key).toBe("mine");
  });

  it("never takes a per-PR key or a slot that already holds another PR", () => {
    const url = "https://github.com/Synap-core/synap-cli/pull/9";
    const other = "https://github.com/Synap-core/backend/pull/1650";
    // A hand- or ship-recorded pr-<repo>-<n>: another PR's, never the slot.
    expect(prOutputKey([{ key: "pr-backend-1650", kind: "pull_request", ref: { url: other } }], "synap-cli", 9, url)).toEqual({ key: "pr-synap-cli-9", declared: false });
    expect(prOutputKey([{ key: "pr-backend-1650", kind: "pull_request" }], "synap-cli", 9, url)).toEqual({ key: "pr-synap-cli-9", declared: false });
    // The declared slot once it holds a PR (claimed, not yet met) is that PR's.
    expect(prOutputKey([{ key: "pull-request", kind: "pull_request", met: false, ref: { url: other } }], "synap-cli", 9, url)).toEqual({ key: "pr-synap-cli-9", declared: false });
    // A re-run: this PR's own outcome, declared only when it is the playbook's slot.
    expect(prOutputKey([{ key: "pr-synap-cli-9", kind: "pull_request", ref: { url } }], "synap-cli", 9, url)).toEqual({ key: "pr-synap-cli-9", declared: false });
    expect(prOutputKey([{ key: "pull-request", kind: "pull_request", met: true, ref: { url } }], "synap-cli", 9, url)).toEqual({ key: "pull-request", declared: true });
  });

  it("knows a pod that predates the settles hold", () => {
    expect(settlesUnknown('hold.until.to for "pr:" must be merged or closed or checks_failed or checks_green.')).toBe(true);
    expect(settlesUnknown('hold.until.to for "pr:" must be merged or closed or checks_failed or checks_green or settles.')).toBe(false);
    expect(settlesUnknown("Focus session x not found")).toBe(false);
  });
});
