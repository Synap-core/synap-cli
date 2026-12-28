import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { podPassSource, type InstallationTokenSource } from "./worker-github-app.js";
import { findOnPath, GITHUB_PASS_HOST, startTokenBroker, writeGithubHelpers } from "./worker-github-broker.js";

const T0 = Date.parse("2026-10-28T12:00:00Z");
let t = T0;
let minted = 0;
/** The pod's code-pass door: a new token, valid one hour, at each ask. */
const fakePod = (async () => {
  minted++;
  return { ok: true, status: 200, text: async () => JSON.stringify({ host: "github.com", secret: `ghs_${minted}`, expiresAt: new Date(t + 3600_000).toISOString() }) };
}) as unknown as typeof fetch;
const podSource = () =>
  podPassSource({ podUrl: "https://pod.test", apiKey: "k", sessionId: "s1", process: "box:1:1", epoch: 1, fetchImpl: fakePod, now: () => t });

const run = (bin: string, args: string[], env: Record<string, string>, input?: string) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const c = execFile(bin, args, { env }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    );
    // A helper may exit without reading its stdin (the git helper on `store`):
    // the write then fails with EPIPE, which is the child's choice, not a test failure.
    c.stdin?.on("error", () => {});
    c.stdin?.end(input ?? "");
  });

const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

const setup = async (source?: InstallationTokenSource) => {
  t = T0;
  minted = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
  const realGh = path.join(dir, "real-gh");
  fs.writeFileSync(realGh, '#!/bin/sh\necho "gh-as:$GH_TOKEN args:$*"\n', { mode: 0o755 });
  const binDir = path.join(dir, "bin");
  const { gitHelper } = writeGithubHelpers(binDir, { realGh });
  const broker = startTokenBroker();
  closers.push(() => broker.close());
  await broker.ready;
  const env = { SYNAP_GH_SOCK: broker.sock, SYNAP_GH_RUN: broker.admit(source ?? podSource()), PATH: `${binDir}:/usr/bin:/bin` };
  return { binDir, gitHelper, env, broker };
};

describe("the GitHub helpers a run uses", () => {
  it("gh runs with a token that is still valid after the first hour (the clock is stubbed)", async () => {
    const { binDir, env } = await setup();
    const first = await run(path.join(binDir, "gh"), ["pr", "list"], env);
    expect(first.stdout.trim()).toBe("gh-as:ghs_1 args:pr list");
    t = T0 + 30 * 60_000;
    expect((await run(path.join(binDir, "gh"), [], env)).stdout).toContain("ghs_1"); // reused, not re-minted
    t = T0 + 61 * 60_000; // past the first token's end
    const later = await run(path.join(binDir, "gh"), ["pr", "list"], env);
    expect(later.stdout.trim()).toBe("gh-as:ghs_2 args:pr list");
  });

  it("the git credential helper answers `get` with a fresh token and nothing for other operations", async () => {
    const { gitHelper, env } = await setup();
    const get = await run(gitHelper, ["get"], env, "protocol=https\nhost=github.com\n\n");
    expect(get.stdout).toBe("username=x-access-token\npassword=ghs_1\n");
    t = T0 + 61 * 60_000;
    expect((await run(gitHelper, ["get"], env, "protocol=https\nhost=github.com\n\n")).stdout).toContain("password=ghs_2");
    expect((await run(gitHelper, ["store"], env, "x\n")).stdout).toBe("");
  });

  it("the git credential helper hands the pass only to https on the pass's own host", async () => {
    const { gitHelper, env } = await setup();
    const ask = async (input: string) => run(gitHelper, ["get"], env, input);
    expect(GITHUB_PASS_HOST).toBe("github.com");
    expect((await ask("protocol=https\nhost=github.com\npath=o/r.git\n\n")).stdout).toContain("password=ghs_1");
    for (const input of [
      "protocol=https\nhost=gitlab.com\n\n",
      "protocol=https\nhost=evil.example\n\n",
      "protocol=https\nhost=github.com.evil.example\n\n",
      "protocol=https\nhost=evilgithub.com\n\n",
      "protocol=https\nhost=GITHUB.COM\n\n",
      "protocol=http\nhost=github.com\n\n",
      "host=github.com\n\n",
      "protocol=https\n\n",
      "",
    ]) {
      const r = await ask(input);
      expect({ input, code: r.code, stdout: r.stdout }).toEqual({ input, code: 0, stdout: "" });
    }
    expect(minted).toBe(1); // no refused ask reached the broker
  });

  it("a broker that cannot mint makes gh fail without calling the real gh (no fall back to another login)", async () => {
    const { binDir, env } = await setup({
      get: async () => {
        throw new Error("GitHub answered 401");
      },
    });
    const r = await run(path.join(binDir, "gh"), ["pr", "list"], env);
    expect(r.code).not.toBe(0);
    expect(r.stdout).not.toContain("gh-as");
    expect(r.stderr).toContain("401");
  });

  it("a run whose pass was revoked (replaced on its session) gets no token: gh fails without calling the real gh, git gets no password", async () => {
    const { binDir, gitHelper, env, broker } = await setup();
    expect((await run(path.join(binDir, "gh"), [], env)).stdout).toContain("gh-as:ghs_1");
    broker.revoke(env.SYNAP_GH_RUN);
    const gh = await run(path.join(binDir, "gh"), ["pr", "create"], env);
    expect(gh.code).not.toBe(0);
    expect(gh.stdout).not.toContain("gh-as");
    expect(gh.stderr).toContain("replaced");
    const get = await run(gitHelper, ["get"], env, "protocol=https\nhost=github.com\n\n");
    expect(get.stdout).not.toContain("password=");
    // Another run's pass still works.
    expect((await run(path.join(binDir, "gh"), [], { ...env, SYNAP_GH_RUN: broker.admit(podSource()) })).stdout).toContain("gh-as:ghs_2");
  });

  it("each pass is answered from its own run's source, never another run's", async () => {
    const { binDir, env, broker } = await setup({ get: async () => "ghs_run_a" });
    const b = broker.admit({ get: async () => "ghs_run_b" });
    expect((await run(path.join(binDir, "gh"), [], env)).stdout).toContain("gh-as:ghs_run_a");
    expect((await run(path.join(binDir, "gh"), [], { ...env, SYNAP_GH_RUN: b })).stdout).toContain("gh-as:ghs_run_b");
  });

  it("the pod's 409 RUN_SUPERSEDED mid-run revokes the run's pass: no token from then on, even once the pod would answer again", async () => {
    let superseded = false;
    let pass = "";
    let asks = 0;
    const pod = (async () => {
      asks++;
      return superseded
        ? { ok: false, status: 409, text: async () => JSON.stringify({ code: "RUN_SUPERSEDED", by: "other:1:1", epoch: 2, message: "This run was replaced" }) }
        : { ok: true, status: 200, text: async () => JSON.stringify({ host: "github.com", secret: "ghs_live", expiresAt: new Date(t + 3600_000).toISOString() }) };
    }) as unknown as typeof fetch;
    t = T0;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
    const realGh = path.join(dir, "real-gh");
    fs.writeFileSync(realGh, '#!/bin/sh\necho "gh-as:$GH_TOKEN"\n', { mode: 0o755 });
    const binDir = path.join(dir, "bin");
    writeGithubHelpers(binDir, { realGh });
    const broker = startTokenBroker();
    closers.push(() => broker.close());
    await broker.ready;
    const source = podPassSource({
      podUrl: "https://pod.test",
      apiKey: "k",
      sessionId: "s1",
      process: "box:1:1",
      epoch: 1,
      fetchImpl: pod,
      now: () => t,
      onSuperseded: () => broker.revoke(pass),
    });
    pass = broker.admit(source);
    const env = { SYNAP_GH_SOCK: broker.sock, SYNAP_GH_RUN: pass, PATH: `${binDir}:/usr/bin:/bin` };
    expect((await run(path.join(binDir, "gh"), [], env)).stdout).toContain("gh-as:ghs_live");
    superseded = true;
    t = T0 + 56 * 60_000; // the held token is near its end: the source asks the pod again
    const r = await run(path.join(binDir, "gh"), [], env);
    expect(r.code).not.toBe(0);
    expect(r.stdout).not.toContain("gh-as");
    expect(r.stderr).toContain("RUN_SUPERSEDED");
    superseded = false;
    const after = await run(path.join(binDir, "gh"), [], env);
    expect(after.code).not.toBe(0);
    expect(after.stderr).toContain("replaced");
    expect(asks).toBe(2); // the revoked pass never asks the pod again
  });

  it("a pass the broker never admitted (or none) gets no token", async () => {
    const { binDir, env } = await setup();
    for (const pass of ["not-a-pass", ""]) {
      const r = await run(path.join(binDir, "gh"), [], { ...env, SYNAP_GH_RUN: pass });
      expect(r.code).not.toBe(0);
      expect(r.stdout).not.toContain("gh-as");
    }
  });

  it("no helper carries a token or the worker's key: each asks the broker at every call", async () => {
    const { binDir, env } = await setup();
    expect((await run(path.join(binDir, "gh"), [], env)).stdout).toContain("ghs_1");
    for (const f of fs.readdirSync(binDir)) {
      const text = fs.readFileSync(path.join(binDir, f), "utf8");
      expect(text).not.toContain("ghs_1");
      expect(text).not.toMatch(/Bearer|apiKey/);
    }
  });
});

describe("findOnPath", () => {
  it("skips the helpers' own folder, so the wrapper never calls itself", () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), "fp-"));
    const b = fs.mkdtempSync(path.join(os.tmpdir(), "fp-"));
    for (const d of [a, b]) fs.writeFileSync(path.join(d, "gh"), "#!/bin/sh\n", { mode: 0o755 });
    expect(findOnPath("gh", `${a}:${b}`, a)).toBe(path.join(b, "gh"));
    expect(findOnPath("nope", `${a}:${b}`, a)).toBeUndefined();
  });
});
