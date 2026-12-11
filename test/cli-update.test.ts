/**
 * A synap too old for the pod (plan d8d386c6 §2): the pod's 426
 * `cli_outdated` on the waker's poll and the worker's claim stops new work
 * with one `synap update` line; the waker updates itself when its person
 * switched "Update automatically" on (at most once an hour); pod admin's
 * "Update now" (`cli_update`) is reported done BEFORE the restart.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CliOutdatedError, cliOutdatedOf } from "../src/lib/cli-outdated.js";
import { claimRun } from "../src/commands/worker-claim.js";
import { createWaker, fetchWakeList, runWakerLoop, type WakeList } from "../src/commands/waker.js";
import { AUTO_UPDATE_EVERY_MS, autoUpdateFile, CLI_LATEST, runAutoUpdate, runUpdate } from "../src/commands/update.js";
import type { ServiceDeps } from "../src/commands/worker-service.js";
import { runJob, type RunnerDeps } from "../src/lib/host/lease.js";
import { CLI_UPDATE_JOB_KIND, type LeasedCliUpdateJob } from "../src/lib/host/wire.js";

const OUTDATED = { code: "cli_outdated", minimum: "1.13.1", current: "1.12.0" };
const GOOD: WakeList = { computer: { id: "m-1", name: "CT112" }, wakesAgents: true, leaseMs: 120_000, agents: [{ agentUserId: "a-1", name: "a", sessions: [{ id: "s-1" }] }], unreadable: [] };

const answers = (list: Array<{ status: number; body: unknown }>) => {
  let i = 0;
  return (async () => {
    const a = list[Math.min(i++, list.length - 1)]!;
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
};

describe("the pod's cli_outdated refusal", () => {
  it("is read only from a 426 with that code", () => {
    expect(cliOutdatedOf(426, OUTDATED)).toEqual({ minimum: "1.13.1", current: "1.12.0" });
    expect(cliOutdatedOf(426, { ...OUTDATED, computer: { autoUpdate: true } })).toMatchObject({ autoUpdate: true });
    expect(cliOutdatedOf(426, { code: "OTHER" })).toBeUndefined();
    expect(cliOutdatedOf(409, OUTDATED)).toBeUndefined();
  });

  it("the waker's poll throws it as its own error, with the one line to run", async () => {
    const err = await fetchWakeList("https://pod", "k", answers([{ status: 426, body: OUTDATED }])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliOutdatedError);
    expect((err as Error).message).toMatch(/has 1\.12\.0, the pod needs 1\.13\.1 or newer.*synap update/);
  });

  it("the worker's claim answers outdated (no launch)", async () => {
    const r = await claimRun({ podUrl: "https://pod", apiKey: "k", sessionId: "s", process: "p", fetchImpl: answers([{ status: 426, body: OUTDATED }]) });
    expect(r).toMatchObject({ kind: "outdated", minimum: "1.13.1" });
  });
});

describe("the waker refused as too old", () => {
  const mk = (pod: typeof fetch, autoUpdates: number[]) => {
    const said: string[] = [];
    const started: string[] = [];
    const waker = createWaker({
      podUrl: "https://pod",
      computerKey: "k",
      fetchImpl: pod,
      saved: () => new Map([["a-1", "a"]]),
      startWorker: (name) => (started.push(name), { done: Promise.resolve(0) }),
      say: (l) => said.push(l),
      autoUpdate: async () => void autoUpdates.push(1),
    });
    return { waker, said, started };
  };

  it("starts nothing, says the update line once, and does not update on its own while the switch is off", async () => {
    const ups: number[] = [];
    const w = mk(answers([{ status: 426, body: OUTDATED }]), ups);
    for (let i = 0; i < 2; i++) await expect(w.waker.tick()).rejects.toBeInstanceOf(CliOutdatedError);
    expect(w.started).toEqual([]);
    expect(w.said.filter((l) => l.includes("synap update"))).toHaveLength(1);
    expect(ups).toEqual([]);
  });

  it("updates on its own when the refusal says autoUpdate, or the last good poll did", async () => {
    const said = [] as number[];
    await expect(mk(answers([{ status: 426, body: { ...OUTDATED, computer: { autoUpdate: true } } }]), said).waker.tick()).rejects.toThrow();
    expect(said).toHaveLength(1);
    const remembered = [] as number[];
    const w = mk(answers([{ status: 200, body: { ...GOOD, computer: { ...GOOD.computer, autoUpdate: true } } }, { status: 426, body: OUTDATED }]), remembered);
    await w.waker.tick();
    await expect(w.waker.tick()).rejects.toThrow();
    expect(remembered).toHaveLength(1);
  });

  it("its loop polls slowly (60 s) and never counts it as a failed poll", async () => {
    const logged: string[] = [];
    const slept: number[] = [];
    const stop = new AbortController();
    await runWakerLoop({
      waker: {
        tick: async () => {
          throw new CliOutdatedError(OUTDATED);
        },
        waitForWorkers: async () => {},
        stopWorkers: async () => {},
      },
      intervalMs: 30_000,
      signal: stop.signal,
      log: (l) => logged.push(l),
      sleep: async (ms) => {
        slept.push(ms);
        if (slept.length === 3) stop.abort();
      },
    });
    expect(slept).toEqual([60_000, 60_000, 60_000]);
    expect(logged.some((l) => l.includes("poll failed"))).toBe(false);
  });
});

describe("runAutoUpdate: at most once an hour, its start written before it runs", () => {
  it("runs, then is not due for an hour", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "auto-up-"));
    let t = 1_000_000_000;
    const seenFileDuring: boolean[] = [];
    const update = async () => (seenFileDuring.push(fs.existsSync(autoUpdateFile(home))), 0);
    const d = { home, now: () => t, update, say: () => {} };
    expect(await runAutoUpdate(d)).toBe("ran");
    expect(seenFileDuring).toEqual([true]);
    t += AUTO_UPDATE_EVERY_MS - 1;
    expect(await runAutoUpdate(d)).toBe("not-due");
    t += 1;
    expect(await runAutoUpdate(d)).toBe("ran");
  });
});

describe("runUpdate tells who waits on it once npm installed, BEFORE the waker restarts", () => {
  const mac = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "up-hook-"));
    const order: string[] = [];
    const service: ServiceDeps = {
      home,
      uid: 501,
      platform: "darwin",
      launchctl: async (args) => (order.push(`launchctl ${args[0]}`), { code: 0, stdout: "state = running\n", stderr: "" }),
    };
    return { service, order };
  };
  const synapPath = "/usr/local/lib/node_modules/@synap-core/cli/dist/index.js";

  it("installed: the hook gets the version, after npm and before any restart", async () => {
    const m = mac();
    fs.mkdirSync(path.join(m.service.home, "Library", "LaunchAgents"), { recursive: true });
    fs.writeFileSync(path.join(m.service.home, "Library", "LaunchAgents", "live.synap.waker.plist"), "<plist/>");
    const code = await runUpdate({
      synapPath,
      service: m.service,
      npm: async (args) => (m.order.push(`npm ${args.join(" ")}`), 0),
      refreshWaker: async () => (m.order.push("refresh"), 0),
      installedVersion: async () => "1.14.0",
      onInstalled: async (v) => void m.order.push(`installed ${v}`),
      say: () => {},
      warn: () => {},
    });
    expect(code).toBe(0);
    expect(m.order.slice(0, 2)).toEqual([`npm install -g ${CLI_LATEST}`, "installed 1.14.0"]);
    expect(m.order.indexOf("installed 1.14.0")).toBeLessThan(m.order.findIndex((o) => o === "refresh" || o.startsWith("launchctl")));
  });

  it("npm failed: the hook is never called", async () => {
    const m = mac();
    let called = false;
    const code = await runUpdate({
      synapPath,
      service: m.service,
      npm: async () => 1,
      refreshWaker: async () => 0,
      onInstalled: async () => void (called = true),
      say: () => {},
      warn: () => {},
    });
    expect(code).toBe(1);
    expect(called).toBe(false);
  });
});

describe("the cli_update host job", () => {
  const job: LeasedCliUpdateJob = {
    id: "j-1",
    kind: CLI_UPDATE_JOB_KIND,
    leaseId: "l-1",
    leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    heartbeatIntervalSeconds: 60,
    attempt: 1,
    queuedAt: new Date().toISOString(),
    installation: null,
    spec: {},
    parameters: {},
  };
  const hub = (order: string[]) => ({
    lease: async () => null,
    heartbeat: async (_j: unknown, phase: string) => (order.push(`heartbeat ${phase}`), { leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), stopRequested: false }),
    finish: async (_j: unknown, body: { status: string; steps?: Array<{ detail?: string }>; output?: unknown }) => (order.push(`finish ${body.status}: ${body.steps?.[0]?.detail}`), {}),
    report: async () => ({}),
    upload: async () => ({}),
  });
  const deps = (order: string[], cliUpdate?: RunnerDeps["cliUpdate"]) =>
    ({ hub: hub(order), log: () => {}, ...(cliUpdate ? { cliUpdate } : {}) }) as unknown as RunnerDeps;

  it("reports done, `installed <v>, restarting`, BEFORE the restart", async () => {
    const order: string[] = [];
    const body = await runJob(
      job,
      deps(order, {
        update: async (onInstalled) => {
          order.push("npm install");
          await onInstalled("1.14.0");
          order.push("restart");
          return { code: 0, warnings: [] };
        },
      })
    );
    expect(order).toEqual(["heartbeat running", "npm install", "finish done: installed 1.14.0, restarting", "restart"]);
    expect(body?.output).toEqual({ installed: "1.14.0" });
  });

  it("an install that failed is reported failed with npm's words", async () => {
    const order: string[] = [];
    await runJob(job, deps(order, { update: async () => ({ code: 1, warnings: ["npm install -g @synap-core/cli@latest failed (exit 243)"] }) }));
    expect(order.at(-1)).toBe("finish failed: npm install -g @synap-core/cli@latest failed (exit 243)");
  });

  it("a runner that does not update synap finishes it failed, naming the waker", async () => {
    const order: string[] = [];
    await runJob(job, deps(order));
    expect(order).toEqual(["finish failed: this computer's host runner does not update synap: the waker does (synap waker install)"]);
  });
});
