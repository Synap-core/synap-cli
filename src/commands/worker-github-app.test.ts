import { describe, expect, it } from "vitest";
import { GithubPassError, githubRunEnv, netrcNamesGithub, podPassSource, RUN_GITHUB_FLOOR_KEYS, runIsolationEnv, withGithubFloor } from "./worker-github-app.js";

const T0 = Date.parse("2026-12-19T12:00:00Z");
const S = "51bd2f82-690b-409c-ab55-b3a2b8f8622c";

interface Asked {
  url: string;
  init: { method: string; headers: Record<string, string>; body: string };
}

/** The pod's pass door: each ask answers the next of `answers` (status, body); the last one repeats. */
const pod = (answers: Array<[number, unknown]>, asked: Asked[] = []) =>
  (async (url: string, init: Asked["init"]) => {
    asked.push({ url, init });
    const [status, body] = answers[Math.min(asked.length - 1, answers.length - 1)];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  }) as unknown as typeof fetch;

const pass = (token: string, at: number) => [200, { host: "github.com", username: "x-access-token", secret: token, expiresAt: new Date(at + 3600_000).toISOString(), repos: ["o/r"] }] as [number, unknown];

const source = (fetchImpl: typeof fetch, o: { now?: () => number; epoch?: number; onSuperseded?: () => void } = {}) =>
  podPassSource({ podUrl: "https://pod.test/", apiKey: "synap_hub_k", sessionId: S, process: "box:1:2", epoch: "epoch" in o ? o.epoch : 3, fetchImpl, now: o.now ?? (() => T0), onSuperseded: o.onSuperseded });

describe("podPassSource: a run's GitHub pass, from the pod", () => {
  it("asks the pod's door for the live claimed run (its process and epoch, on the agent's key), with no token in the URL", async () => {
    const asked: Asked[] = [];
    expect(await source(pod([pass("ghs_a", T0)], asked)).get()).toBe("ghs_a");
    expect(asked).toHaveLength(1);
    expect(asked[0].url).toBe(`https://pod.test/api/hub/focus-sessions/${S}/code-pass`);
    expect(asked[0].init.method).toBe("POST");
    expect(asked[0].init.headers.Authorization).toBe("Bearer synap_hub_k");
    expect(JSON.parse(asked[0].init.body)).toEqual({ process: "box:1:2", epoch: 3 });
  });

  it("keeps the pass until 5 min before it ends, then asks again; never two asks at once", async () => {
    const asked: Asked[] = [];
    let t = T0;
    const src = source(pod([pass("ghs_1", T0), pass("ghs_2", T0 + 55 * 60_000)], asked), { now: () => t });
    expect(await Promise.all([src.get(), src.get()])).toEqual(["ghs_1", "ghs_1"]);
    expect(asked).toHaveLength(1);
    t = T0 + 54 * 60_000;
    expect(await src.get()).toBe("ghs_1"); // cached
    expect(asked).toHaveLength(1);
    t = T0 + 56 * 60_000;
    expect(await src.get()).toBe("ghs_2"); // refreshed
    expect(asked).toHaveLength(2);
  });

  it("each refusal only the person can lift carries its code and what they do; the error never carries a token", async () => {
    const cases: Array<[number, Record<string, unknown>, RegExp]> = [
      [403, { code: "GITHUB_PUSH_NOT_GRANTED", error: "The person has not allowed agents to push to GitHub." }, /allow agents to push.*pod admin/],
      [403, { code: "GITHUB_REPOS_NOT_GRANTED", error: "x" }, /name the repositories/],
      [412, { code: "GITHUB_POD_NOT_ENROLLED", error: "x" }, /enrol this pod/],
      [503, { code: "GITHUB_NO_CONTROL_PLANE", error: "x" }, /connect this pod to a Control Plane/],
      [403, { code: "GITHUB_MINT_REFUSED", cpCode: "GITHUB_NOT_CONNECTED", error: "x" }, /connect your GitHub installation on the Control Plane/],
      // The CP's 503 GITHUB_MINT_DISABLED, relayed by the pod.
      [502, { code: "GITHUB_MINT_REFUSED", cpCode: "GITHUB_MINT_DISABLED", error: "The Control Plane refused the GitHub token (GITHUB_MINT_DISABLED)." }, /switch GitHub token minting on/],
      [404, {}, /update the pod/],
    ];
    for (const [status, body, lifts] of cases) {
      const err = await source(pod([[status, body]])).get().then(
        () => undefined,
        (e: unknown) => e
      );
      expect(err, String(body.code)).toBeInstanceOf(GithubPassError);
      const e = err as GithubPassError;
      expect(e.code).toBe(body.code ?? "GITHUB_PASS_UNSUPPORTED");
      expect(e.cpCode).toBe(body.cpCode);
      expect(e.personLifts).toMatch(lifts);
      expect(e.message).toContain(String(status));
    }
  });

  it("a transient failure (rate limit, a 5xx with no code, the network) is no refusal for the person", async () => {
    for (const fetchImpl of [
      pod([[429, { code: "GITHUB_PASS_RATE_LIMITED", error: "x" }]]),
      pod([[502, { code: "GITHUB_MINT_FAILED", error: "x" }]]),
      pod([[500, null]]),
      (async () => {
        throw new Error("ECONNRESET");
      }) as unknown as typeof fetch,
    ]) {
      const e = (await source(fetchImpl).get().catch((x: unknown) => x)) as GithubPassError;
      expect(e).toBeInstanceOf(GithubPassError);
      expect(e.personLifts).toBeUndefined();
    }
  });

  it("409 RUN_SUPERSEDED: onSuperseded is called and the held pass is dropped (no token for a replaced run)", async () => {
    let t = T0;
    let superseded = 0;
    const src = source(pod([pass("ghs_1", T0), [409, { code: "RUN_SUPERSEDED", by: "other:1:1", epoch: 4, message: "This run was replaced." }]]), {
      now: () => t,
      onSuperseded: () => superseded++,
    });
    expect(await src.get()).toBe("ghs_1");
    t = T0 + 56 * 60_000;
    const e = (await src.get().catch((x: unknown) => x)) as GithubPassError;
    expect(e.code).toBe("RUN_SUPERSEDED");
    expect(e.personLifts).toBeUndefined();
    expect(e.message).not.toContain("ghs_1");
    expect(superseded).toBe(1);
  });

  it("a pod with no code-pass door (404) is asked at github-pass, in its older words, then only there", async () => {
    const asked: Asked[] = [];
    const old = (token: string, at: number) => [200, { token, expiresAt: new Date(at + 3600_000).toISOString(), repositories: ["o/r"], permissions: {} }] as [number, unknown];
    let t = T0;
    const src = source(pod([[404, {}], old("ghs_1", T0), old("ghs_2", T0 + 56 * 60_000)], asked), { now: () => t });
    expect(await src.get()).toBe("ghs_1");
    t = T0 + 56 * 60_000;
    expect(await src.get()).toBe("ghs_2");
    expect(asked.map((a) => a.url.split("/").pop())).toEqual(["code-pass", "github-pass", "github-pass"]);
    expect(JSON.parse(asked[1].init.body)).toEqual({ process: "box:1:2", epoch: 3 });
  });

  it("a pass for another code host is never handed to the run, and the error does not carry its secret", async () => {
    const other = { host: "gitlab.com", username: "oauth2", secret: "glpat_1", expiresAt: new Date(T0 + 3600_000).toISOString(), repos: ["o/r"] };
    const e = (await source(pod([[200, other]])).get().catch((x: unknown) => x)) as GithubPassError;
    expect(e).toBeInstanceOf(GithubPassError);
    expect(e.message).toContain("not for github.com");
    expect(e.message).not.toContain("glpat_1");
  });

  it("a claim with no epoch (an older pod) gets no pass, and the pod is not asked", async () => {
    const asked: Asked[] = [];
    const e = (await source(pod([pass("ghs_1", T0)], asked), { epoch: undefined }).get().catch((x: unknown) => x)) as GithubPassError;
    expect(e.code).toBe("GITHUB_PASS_UNSUPPORTED");
    expect(asked).toEqual([]);
  });
});

describe("githubRunEnv", () => {
  const g = { token: "ghs_x", sock: "/s", binDir: "/b", gitHelper: "/b/git-credential-synap", ghConfigDir: "/c" };
  it("puts the helpers first on PATH, gh on an empty config dir, and resets the credential helpers first", () => {
    const e = githubRunEnv(g, "/usr/bin:/bin");
    expect(e.PATH).toBe("/b:/usr/bin:/bin");
    expect(e.GH_CONFIG_DIR).toBe("/c");
    expect(e.SYNAP_GH_SOCK).toBe("/s");
    expect(e.GH_TOKEN).toBe("ghs_x");
    expect([e.GIT_CONFIG_KEY_0, e.GIT_CONFIG_VALUE_0]).toEqual(["credential.helper", ""]);
    expect(e.GIT_CONFIG_VALUE_1).toBe("!/b/git-credential-synap");
    expect(e.GIT_CONFIG_COUNT).toBe("2");
    expect(e.GIT_TERMINAL_PROMPT).toBe("0");
    expect(e.GIT_SSH_COMMAND).toContain("IdentityFile=/dev/null");
    expect(e.GIT_ASKPASS).toBe("");
  });
});

describe("withGithubFloor", () => {
  it("puts back every floor key an edit removed or changed, and drops one the run never had", () => {
    const full: NodeJS.ProcessEnv = { PATH: "/p", ...runIsolationEnv("/run-gh") };
    const edited: NodeJS.ProcessEnv = { ...full, GH_TOKEN: "x", GITHUB_TOKEN: "person" };
    for (const k of ["GH_CONFIG_DIR", "GIT_CONFIG_COUNT", "GIT_SSH_COMMAND", "GIT_ASKPASS"]) delete edited[k];
    const out = withGithubFloor(edited, full);
    for (const k of RUN_GITHUB_FLOOR_KEYS) expect(out[k], k).toBe(full[k]);
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.PATH).toBe("/p");
  });
});

describe("netrcNamesGithub", () => {
  it("finds a github.com machine entry, and only that", () => {
    expect(netrcNamesGithub("machine github.com login me password x")).toBe(true);
    expect(netrcNamesGithub("default\nmachine api.github.com\n  login me")).toBe(true);
    expect(netrcNamesGithub("machine gitlab.com login me")).toBe(false);
    expect(netrcNamesGithub("machine notgithub.com.example login me")).toBe(false);
  });
});
