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
import { createWaker, fetchWakeList, liveCliUpdate, runWakerLoop, UPDATE_WAIT_MAX_MS, type WakeList } from "../src/commands/waker.js";
import { AUTO_UPDATE_EVERY_MS, autoUpdateFile, CLI_PACKAGE, runAutoUpdate, runUpdate, runUpdateLocked } from "../src/commands/update.js";
import { liveRunsHere } from "../src/commands/worker-state.js";
import { THIS_PROCESS } from "../src/lib/process-group.js";
import type { ServiceDeps } from "../src/commands/worker-service.js";
import { runJob, type RunnerDeps } from "../src/lib/host/lease.js";
import { CLI_UPDATE_JOB_KIND, type LeasedCliUpdateJob } from "../src/lib/host/wire.js";

const until = async (cond: () => boolean, ms = 3_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const OUTDATED = { code: "cli_outdated", minimum: "1.13.1", current: "1.12.0" };
const FENCED = { error: "This door does not support scoped keys yet", code: "GRANT_DOOR_UNSUPPORTED" };
const GOOD: WakeList = { computer: { id: "m-1", name: "CT112" }, wakesAgents: true, leaseMs: 120_000, agents: [{ agentUserId: "a-1", name: "a", sessions: [{ id: "s-1" }] }], unreadable: [] };

/** The plain list's answers, in turn; an older pod: its key fence refuses the long-poll (using up no answer). */
const answers = (list: Array<{ status: number; body: unknown }>) => {
  let i = 0;
  return (async (url: string) => {
    if (url.includes("/wakes/wait")) return new Response(JSON.stringify(FENCED), { status: 403 });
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
  const mk = (pod: typeof fetch, autoUpdates: number[], autoUpdate?: () => Promise<void>) => {
    const said: string[] = [];
    const started: string[] = [];
    const waker = createWaker({
      podUrl: "https://pod",
      computerKey: "k",
      fetchImpl: pod,
      saved: () => new Map([["a-1", "a"]]),
      startWorker: (name) => (started.push(name), { done: Promise.resolve(0) }),
      say: (l) => said.push(l),
      autoUpdate: autoUpdate ?? (async () => void autoUpdates.push(1)),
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
    await w.waker.waitForWorkers();
    await expect(w.waker.tick()).rejects.toThrow();
    expect(remembered).toHaveLength(1);
  });

  it("never while one of its workers runs (the restart would stop it): only once none does", async () => {
    const ups: number[] = [];
    let finish: (code: number) => void = () => {};
    const said: string[] = [];
    const waker = createWaker({
      podUrl: "https://pod",
      computerKey: "k",
      fetchImpl: answers([
        { status: 200, body: { ...GOOD, computer: { ...GOOD.computer, autoUpdate: true } } },
        { status: 426, body: { ...OUTDATED, computer: { autoUpdate: true } } },
      ]),
      saved: () => new Map([["a-1", "a"]]),
      startWorker: () => ({ done: new Promise<number | null>((r) => (finish = r)) }),
      say: (l) => said.push(l),
      autoUpdate: async () => void ups.push(1),
    });
    await waker.tick(); // starts a's worker, which keeps running
    await expect(waker.tick()).rejects.toBeInstanceOf(CliOutdatedError);
    expect(ups).toEqual([]);
    finish(0);
    await waker.waitForWorkers();
    await expect(waker.tick()).rejects.toBeInstanceOf(CliOutdatedError);
    expect(ups).toEqual([1]);
  });

  it("runs the update off the poll: a long update never holds the poll (and the lease) back", async () => {
    const w = mk(answers([{ status: 426, body: { ...OUTDATED, computer: { autoUpdate: true } } }]), [], () => new Promise<void>(() => {}));
    await expect(w.waker.tick()).rejects.toBeInstanceOf(CliOutdatedError);
    await expect(w.waker.tick()).rejects.toBeInstanceOf(CliOutdatedError);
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

describe("an update never stops work running on this computer", () => {
  const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "live-runs-"));
  const writeState = (h: string, agent: string, state: unknown) => {
    fs.mkdirSync(path.join(h, ".synap", "worker", agent), { recursive: true });
    fs.writeFileSync(path.join(h, ".synap", "worker", agent, "state.json"), typeof state === "string" ? state : JSON.stringify(state));
  };

  it("liveRunsHere: a run whose worker (or, recorded without one, whose own process) is still that live process; never a reused pid, a gone worker or a removed agent; an unreadable state is not 'no work'", () => {
    const h = home();
    expect(liveRunsHere(["a", "b"], h)).toEqual({ runs: [], unreadable: [] });
    const started = new Date(THIS_PROCESS.startedAt).toISOString();
    writeState(h, "a", {
      runs: {
        s1: { sessionId: "s1", status: "running", startedAt: "", worker: THIS_PROCESS },
        s2: { sessionId: "s2", status: "running", startedAt: "", worker: { pid: 999_999_9, startedAt: 1 } },
        s3: { sessionId: "s3", status: "done", startedAt: "", worker: THIS_PROCESS },
        // Recorded without a worker: its own pid, checked against when it launched.
        s4: { sessionId: "s4", status: "running", startedAt: started, launchedAt: started, pid: process.pid },
        s5: { sessionId: "s5", status: "running", startedAt: "2020-01-01T00:00:00.000Z", launchedAt: "2020-01-01T00:00:00.000Z", pid: process.pid },
      },
    });
    writeState(h, "b", "{not json");
    // A folder left by an agent no longer saved here is never read.
    writeState(h, "removed", { runs: { s9: { sessionId: "s9", status: "running", startedAt: "", worker: THIS_PROCESS } } });
    writeState(h, "broken-removed", "{not json");
    expect(liveRunsHere(["a", "b"], h)).toEqual({ runs: ["a/s1", "a/s4"], unreadable: ["b"] });
  });

  it("runAutoUpdate while work runs: not run, and not stamped (tried again at the next refusal)", async () => {
    const h = home();
    let ran = 0;
    const r = await runAutoUpdate({ home: h, say: () => {}, busy: () => "a/s1", update: async () => (ran++, 0) });
    expect(r).toBe("busy");
    expect(ran).toBe(0);
    expect(fs.existsSync(autoUpdateFile(h))).toBe(false);
  });

  it("Update now waits for the running work to end, then updates", async () => {
    let live = 2;
    const slept: number[] = [];
    const order: string[] = [];
    const ctx = liveCliUpdate(() => {}, {
      liveRuns: () => ({ runs: live-- > 0 ? ["a/s1"] : [], unreadable: [] }),
      sleep: async (ms) => void slept.push(ms),
      // The update plans to install, then waits in `beforeInstall`.
      update: async (_i, _w, _c, before) => ((await before?.()) ? (order.push("update"), 0) : 1),
    });
    expect(await ctx.update(async () => {})).toEqual({ code: 0, warnings: [] });
    expect(slept).toHaveLength(2);
    expect(order).toEqual(["update"]);
  });

  it("Update now stops waiting when the job is stopped (looked at on every look), without updating", async () => {
    const stop = new AbortController();
    let looks = 0;
    let updated = false;
    const ctx = liveCliUpdate(() => {}, {
      liveRuns: () => (looks++, { runs: ["a/s1"], unreadable: [] }),
      sleep: async () => void (looks === 2 && stop.abort("stopped")),
      update: async (_i, _w, _c, before) => ((await before?.()) ? ((updated = true), 0) : 1),
    });
    const r = await ctx.update(async () => {}, { signal: stop.signal });
    expect(r.code).toBe(1);
    expect(looks).toBe(2);
    expect(updated).toBe(false);
  });

  it("an agent state that cannot be read is named in what the job reports", async () => {
    const ctx = liveCliUpdate(() => {}, {
      liveRuns: () => ({ runs: [], unreadable: ["b"] }),
      sleep: async () => {},
      update: async (_i, _w, _c, before) => ((await before?.()) ? 0 : 1),
    });
    const r = await ctx.update(async () => {});
    expect(r.code).toBe(1);
    expect(r.warnings.join(" ")).toMatch(/Not updated: the state of agent b cannot be read/);
  });

  it("Update now with work still running after 30 minutes: not updated, said why, nothing stopped", async () => {
    let waited = 0;
    let updated = false;
    const ctx = liveCliUpdate(() => {}, {
      liveRuns: () => ({ runs: ["a/s1"], unreadable: [] }),
      sleep: async (ms) => void (waited += ms),
      update: async (_i, _w, _c, before) => ((await before?.()) ? ((updated = true), 0) : 1),
    });
    const r = await ctx.update(async () => {});
    expect(r.code).toBe(1);
    expect(r.warnings.join(" ")).toMatch(/work was still running on this computer after 30 minutes/);
    expect(updated).toBe(false);
    expect(waited).toBe(UPDATE_WAIT_MAX_MS);
  });
});

describe("runUpdateLocked: one update at a time in a process", () => {
  it("two at once never run npm together", async () => {
    let inFlight = 0;
    let most = 0;
    const d = {
      synapPath: "/usr/local/lib/node_modules/@synap-core/cli/dist/index.js",
      service: { home: fs.mkdtempSync(path.join(os.tmpdir(), "lock-")), uid: 501, platform: "darwin" as const, launchctl: async () => ({ code: 113, stdout: "", stderr: "" }) },
      npm: async () => {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight--;
        return 0;
      },
      distTags: async () => ({ latest: "1.14.0" }),
      ownVersion: "1.13.1",
      refreshWaker: async () => 0,
      say: () => {},
      warn: () => {},
    };
    expect(await Promise.all([runUpdateLocked(d), runUpdateLocked(d)])).toEqual([0, 0]);
    expect(most).toBe(1);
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
      distTags: async () => ({ latest: "1.14.0" }),
      refreshWaker: async () => (m.order.push("refresh"), 0),
      // Before npm: the version updated; after: the one npm installed.
      installedVersion: async () => (m.order.some((o) => o.startsWith("npm")) ? "1.14.0" : "1.13.1"),
      onInstalled: async (v) => void m.order.push(`installed ${v}`),
      say: () => {},
      warn: () => {},
    });
    expect(code).toBe(0);
    expect(m.order.slice(0, 2)).toEqual([`npm install -g ${CLI_PACKAGE}@1.14.0`, "installed 1.14.0"]);
    expect(m.order.indexOf("installed 1.14.0")).toBeLessThan(m.order.findIndex((o) => o === "refresh" || o.startsWith("launchctl")));
  });

  it("npm failed: the hook is never called", async () => {
    const m = mac();
    let called = false;
    const code = await runUpdate({
      synapPath,
      service: m.service,
      npm: async () => 1,
      distTags: async () => ({ latest: "1.14.0" }),
      ownVersion: "1.13.1",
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

  it("a stop asked on the pod while it waits for running work: reported stopped, nothing updated", async () => {
    const order: string[] = [];
    let beats = 0;
    const h = {
      ...hub(order),
      heartbeat: async () => ({ leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), stopRequested: ++beats > 1, logsRequested: false }),
    };
    const body = await runJob(job, {
      hub: h,
      log: () => {},
      heartbeatMs: 10,
      cliUpdate: {
        update: async (_installed, run) => {
          await until(() => !!run?.signal?.aborted);
          return { code: 1, warnings: [] };
        },
      },
    } as unknown as RunnerDeps);
    expect(body?.status).toBe("stopped");
    expect(order.at(-1)).toBe("finish stopped: Stopped: a person asked to stop this update.");
  });

  it("an install that failed is reported failed with npm's words", async () => {
    const order: string[] = [];
    await runJob(job, deps(order, { update: async () => ({ code: 1, warnings: ["npm install -g @synap-core/cli@1.14.0 failed (exit 243)"] }) }));
    expect(order.at(-1)).toBe("finish failed: npm install -g @synap-core/cli@1.14.0 failed (exit 243)");
  });

  it("a runner that does not update synap finishes it failed, with the command to run by hand", async () => {
    const order: string[] = [];
    await runJob(job, deps(order));
    expect(order).toEqual(["finish failed: This computer cannot update synap from pod admin. Run `synap update` on it."]);
  });
});
