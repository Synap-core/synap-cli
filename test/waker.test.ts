/**
 * `synap waker` — this computer's waker (plan v2 slice 4). Driven through
 * `createWaker` with a stubbed pod (`fetch`) and a stubbed worker start: what
 * is asserted is what the waker DID with each answer of the pod.
 */

import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WAKER_LABEL,
  WAKER_LONG_POLL_GAP_MS,
  WAKER_LONG_POLL_REPROBE_MS,
  WAKER_UNIT,
  waitWakeList,
  buildWakerServiceSpec,
  createWaker,
  fetchWakeList,
  installLinuxWaker,
  linuxWakerStatus,
  parseWakerInterval,
  planWakes,
  renderWakerUnit,
  runWakerLoop,
  systemdWord,
  uninstallLinuxWaker,
  wakerNotSupportedMessage,
  wakerUnitPath,
  workerLogName,
  stoppedLine,
  wakerWorkerStart,
  postAsAgent,
  workerEnvFromWaker,
  stderrReasonKeeper,
  installWakerAfterInit,
  restartWakerService,
  restartWakerCommandCore,
  staleWakerLine,
  WAKER_STALE_CHECK_MS,
  startWakerHostRunner,
  spawnWorker,
  wakerRunsHostJobs,
  wakerHostPidFile,
  WAKER_HOSTS_ENV,
  type WakeList,
  type WakerInstallDeps,
} from "../src/commands/waker.js";
import { parsePlist, plistPathFor, renderPlist, type ServiceDeps } from "../src/commands/worker-service.js";
import { REWAKE_MS } from "../src/commands/worker-timeouts.js";
import { wakeMark } from "../src/commands/worker-state.js";
import { serveHost, type RunnerDeps } from "../src/lib/host/lease.js";
import { CliOutdatedError } from "../src/lib/cli-outdated.js";
import { processCommand, processStartedAt } from "../src/lib/process-group.js";

const COMPUTER = { id: "m-1", name: "CT112" };
const list = (over: Partial<WakeList> = {}): WakeList => ({
  computer: COMPUTER,
  wakesAgents: true,
  leaseMs: 120_000,
  agents: [],
  unreadable: [],
  ...over,
});
const agent = (id: string, sessions: string[]) => ({
  agentUserId: id,
  name: `agent ${id}`,
  sessions: sessions.map((s) => ({ id: s })),
});

/**
 * A pod that answers each poll with the next list, and records the requests. An older pod: it has no
 * long-poll (`/wakes/wait` answers 404, using up no answer), so the waker polls its plain list.
 */
function pod(answers: Array<WakeList | { status: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  let i = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    if (url.includes("/wakes/wait")) return new Response(JSON.stringify({ error: "Not Found" }), { status: 404 });
    const a = answers[Math.min(i++, answers.length - 1)]!;
    const [status, body] = "status" in a && !("computer" in a) ? [a.status, a.body] : [200, a];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("planWakes — which agents to start now", () => {
  const saved = new Map([
    ["a-1", "hermes-ct112"],
    ["a-2", "claude-code"],
  ]);
  const base = { saved, running: new Set<string>(), woken: new Map(), now: 1_000_000 };

  it("starts a saved agent with a handed session; the switch off starts nothing", () => {
    const l = list({ agents: [agent("a-1", ["s-1"]), agent("a-2", [])] });
    expect(planWakes(l, base).start.map((s) => s.name)).toEqual(["hermes-ct112"]);
    expect(planWakes({ ...l, wakesAgents: false }, base).start).toEqual([]);
  });

  it("never a second worker for an agent already running; an agent not saved here is named, never guessed", () => {
    const l = list({ agents: [agent("a-1", ["s-1"]), agent("a-9", ["s-2"])] });
    const p = planWakes(l, { ...base, running: new Set(["a-1"]) });
    expect(p.start).toEqual([]);
    expect(p.notSaved).toEqual(["agent a-9"]);
  });

  it("a session it already started the agent for: again only after REWAKE_MS (follow-ups), at once for a new one", () => {
    const woken = new Map([["a-1", { sessions: ["s-1"], at: base.now }]]);
    const l = list({ agents: [agent("a-1", ["s-1"])] });
    expect(planWakes(l, { ...base, woken, now: base.now + REWAKE_MS - 1 }).start).toEqual([]);
    expect(planWakes(l, { ...base, woken, now: base.now + REWAKE_MS }).start.map((s) => s.reason)).toEqual([
      "work still handed: checking for follow-ups",
    ]);
    const more = list({ agents: [agent("a-1", ["s-1", "s-2"])] });
    expect(planWakes(more, { ...base, woken, now: base.now + 1 }).start.map((s) => s.reason)).toEqual(["handed s-2"]);
  });
});

describe("planWakes — a session the agent's worker refused wakes nothing", () => {
  const saved = new Map([["a-1", "hermes-ct112"]]);
  const base = { saved, running: new Set<string>(), woken: new Map(), now: 1_000_000 };
  const refused = new Map([["a-1", new Set(["s-1"])]]);

  it("an agent whose only handed sessions it refused is never started, not even to check follow-ups; new work still starts it", () => {
    const l = list({ agents: [agent("a-1", ["s-1"])] });
    expect(planWakes(l, base).start).toHaveLength(1); // without the refusal: started
    expect(planWakes(l, { ...base, refused }).start).toEqual([]);
    const woken = new Map([["a-1", { sessions: ["s-1"], at: base.now }]]);
    expect(planWakes(l, { ...base, woken, refused, now: base.now + REWAKE_MS }).start).toEqual([]);
    const more = list({ agents: [agent("a-1", ["s-1", "s-2"])] });
    expect(planWakes(more, { ...base, refused }).start.map((s) => s.reason)).toEqual(["handed s-2"]);
  });

  it("createWaker reads each saved agent's refusals; one it cannot read is said and woken as before", async () => {
    const p = pod([list({ agents: [agent("a-1", ["s-1"]), agent("a-2", ["s-2"])] })]);
    const said: string[] = [];
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: p.fetchImpl,
      saved: () => new Map([["a-1", "hermes-ct112"], ["a-2", "claude-code"]]),
      refused: (name) => {
        if (name === "claude-code") throw new Error("state.json is not JSON");
        return new Set(["s-1"]);
      },
      startWorker: () => ({ done: Promise.resolve(0) }),
      say: (l) => said.push(l),
    });
    expect((await w.tick()).started).toEqual(["claude-code"]);
    expect(said.join("\n")).toContain("claude-code's worker state could not be read (state.json is not JSON)");
  });
});

describe("fetchWakeList — the poll is the lease", () => {
  it("asks with the computer's key and the waker's runner stamp", async () => {
    const p = pod([list()]);
    await fetchWakeList("https://pod.me.synap.live/", "computer-key", p.fetchImpl);
    expect(p.calls[0]!.url).toBe("https://pod.me.synap.live/api/hub/computers/me/wakes");
    expect(p.calls[0]!.headers.Authorization).toBe("Bearer computer-key");
    expect(p.calls[0]!.headers["X-Synap-Runner"]).toMatch(/^synap-waker\/\S+$/);
  });

  it("a refusal, an older pod or a body that is not one THROWS: never read as an empty list", async () => {
    const at = (a: { status: number; body: unknown }) => fetchWakeList("https://p", "k", pod([a]).fetchImpl);
    await expect(at({ status: 403, body: { code: "NOT_A_COMPUTER", error: "Only a computer" } })).rejects.toThrow(
      /refused the waker \(403 NOT_A_COMPUTER\): Only a computer/
    );
    await expect(at({ status: 404, body: { error: "Not found" } })).rejects.toThrow(/older than the waker/);
    await expect(at({ status: 200, body: "<html>" })).rejects.toThrow(/not JSON/);
    await expect(at({ status: 200, body: { ok: true } })).rejects.toThrow(/not one/);
  });
});

describe("planWakes — a session a live runner already works wakes nothing (dedupe per session)", () => {
  const saved = new Map([["a-1", "hermes-ct112"]]);
  const base = { saved, running: new Set<string>(), woken: new Map(), now: 1_000_000 };
  const withRunning = (sessions: Array<{ id: string; running?: boolean }>) =>
    list({ agents: [{ agentUserId: "a-1", name: "agent a-1", sessions }] });

  it("only running sessions: not started, not even after REWAKE_MS; another session of the same agent still starts it", () => {
    expect(planWakes(withRunning([{ id: "s-1", running: true }]), base).start).toEqual([]);
    const woken = new Map([["a-1", { sessions: [], at: base.now }]]);
    expect(planWakes(withRunning([{ id: "s-1", running: true }]), { ...base, woken, now: base.now + REWAKE_MS }).start).toEqual([]);
    expect(planWakes(withRunning([{ id: "s-1", running: true }, { id: "s-2", running: false }]), base).start.map((s) => s.reason)).toEqual([
      "handed s-2",
    ]);
  });

  it("an older pod's items (no `running`) wake as before", () => {
    expect(planWakes(withRunning([{ id: "s-1" }]), base).start.map((s) => s.reason)).toEqual(["handed s-1"]);
  });

  it("createWaker: once nobody runs that session, it wakes the agent at once (it was never recorded as woken)", async () => {
    const p = pod([
      withRunning([{ id: "s-1", running: true }, { id: "s-2" }]),
      withRunning([{ id: "s-1", running: false }, { id: "s-2" }]),
    ]);
    let finish: (code: number) => void = () => {};
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: p.fetchImpl,
      saved: () => saved,
      startWorker: () => ({ done: new Promise<number | null>((r) => (finish = r)) }),
      say: () => {},
    });
    expect((await w.tick()).started).toEqual(["hermes-ct112"]);
    finish(0);
    await w.waitForWorkers();
    expect((await w.tick()).started).toEqual(["hermes-ct112"]);
  });
});

describe("planWakes — a refusal's session whose pod mark moved is woken at once", () => {
  const saved = new Map([["a-1", "hermes-ct112"]]);
  const base = { saved, running: new Set<string>(), woken: new Map(), now: 1_000_000 };
  const refused = new Map([["a-1", new Set(["s-1"])]]);
  const l = list({ agents: [{ agentUserId: "a-1", name: "a", sessions: [{ id: "s-1", signalAt: "2026-12-02T00:00:00Z" }] }] });

  it("the same mark stays skipped; a moved one (the person answered) wakes it, whatever the back-off", () => {
    const same = new Map([["a-1", new Map([["s-1", wakeMark({ signalAt: "2026-12-02T00:00:00Z" })]])]]);
    expect(planWakes(l, { ...base, refused, refusedMarks: same }).start).toEqual([]);
    const older = new Map([["a-1", new Map([["s-1", wakeMark({ signalAt: "2026-12-01T00:00:00Z" })]])]]);
    expect(planWakes(l, { ...base, refused, refusedMarks: older }).start.map((s) => s.reason)).toEqual(["handed s-1"]);
  });
});

describe("createWaker — its memory survives a restart", () => {
  const wakeList = () => pod([list({ agents: [agent("a-1", ["s-1", "gone"])] }), list({ agents: [agent("a-1", ["s-1"])] })]);
  const mkWaker = (p: ReturnType<typeof pod>, store: { v: Record<string, unknown> }, started: string[]) =>
    createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: p.fetchImpl,
      saved: () => new Map([["a-1", "hermes-ct112"]]),
      loadWoken: () => store.v as never,
      saveWoken: (w) => void (store.v = w as never),
      startWorker: (name) => {
        started.push(name);
        return { done: Promise.resolve(0) };
      },
      say: () => {},
    });

  it("a restarted waker does not wake the agent again for a session it already woke it for; one no longer handed is forgotten", async () => {
    const store: { v: Record<string, unknown> } = { v: {} };
    const started: string[] = [];
    const first = mkWaker(wakeList(), store, started);
    expect((await first.tick()).started).toEqual(["hermes-ct112"]);
    await first.waitForWorkers();
    expect(store.v).toMatchObject({ "a-1": { sessions: ["s-1", "gone"] } });
    // The restart: a new waker over the saved memory, and the pod now hands s-1 only.
    const second = mkWaker(pod([list({ agents: [agent("a-1", ["s-1"])] })]), store, started);
    expect((await second.tick()).started).toEqual([]);
    expect(started).toHaveLength(1);
    expect((store.v["a-1"] as { sessions: string[] }).sessions).toEqual(["s-1"]); // pruned to what is handed
  });

  it("without a memory (the first start) every handed session is new", async () => {
    const started: string[] = [];
    const w = mkWaker(pod([list({ agents: [agent("a-1", ["s-1"])] })]), { v: {} }, started);
    expect((await w.tick()).started).toEqual(["hermes-ct112"]);
  });

  it("a memory that cannot be kept is said once and never fails the tick", async () => {
    const said: string[] = [];
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: pod([list({ agents: [agent("a-1", ["s-1"])] })]).fetchImpl,
      saved: () => new Map([["a-1", "x"]]),
      saveWoken: () => {
        throw new Error("disk full");
      },
      startWorker: () => ({ done: Promise.resolve(0) }),
      say: (l) => said.push(l),
    });
    expect((await w.tick()).started).toEqual(["x"]);
    expect(said.join("\n")).toContain("could not be kept (disk full)");
  });
});

describe("createWaker — a computer's agents start when work is handed to them", () => {
  it("starts each due agent once, never twice while it runs, and again for new work", async () => {
    const p = pod([
      list({ agents: [agent("a-1", ["s-1"])] }),
      list({ agents: [agent("a-1", ["s-1"])] }),
      list({ agents: [agent("a-1", ["s-1", "s-2"])] }),
    ]);
    const started: string[] = [];
    let finish: (code: number) => void = () => {};
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: p.fetchImpl,
      saved: () => new Map([["a-1", "hermes-ct112"]]),
      startWorker: (name) => {
        started.push(name);
        return { done: new Promise<number | null>((r) => (finish = r)) };
      },
      say: () => {},
    });
    expect((await w.tick()).started).toEqual(["hermes-ct112"]);
    // Still running: the same work does not start a second worker.
    expect((await w.tick()).started).toEqual([]);
    finish(0);
    await w.waitForWorkers();
    // A new session handed: started again.
    expect((await w.tick()).started).toEqual(["hermes-ct112"]);
    expect(started).toEqual(["hermes-ct112", "hermes-ct112"]);
    // An older pod: the long-poll is asked once (404), then its plain list is polled.
    expect(p.calls.map((c) => c.url)).toEqual([
      "https://p/api/hub/computers/me/wakes/wait?waitSeconds=1",
      "https://p/api/hub/computers/me/wakes",
      "https://p/api/hub/computers/me/wakes",
      "https://p/api/hub/computers/me/wakes",
    ]);
  });

  it("the switch off: nothing starts, and it is said once", async () => {
    const lines: string[] = [];
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: pod([list({ wakesAgents: false, agents: [agent("a-1", ["s-1"])], why: "Turn it on in pod admin" })]).fetchImpl,
      saved: () => new Map([["a-1", "x"]]),
      startWorker: () => {
        throw new Error("must not start");
      },
      say: (l) => lines.push(l),
    });
    expect(await w.tick()).toEqual({ wakesAgents: false, started: [], longPoll: false, paced: false });
    await w.tick();
    expect(lines.filter((l) => l.includes('"Wakes agents" is off'))).toHaveLength(1);
  });
});

describe("the waker's login service", () => {
  it("runs this synap's `waker` with the person's PATH (it starts their engines), one label per computer", () => {
    const spec = buildWakerServiceSpec(
      { protocols: "work-folder" },
      { home: "/Users/a", nodePath: "/opt/node/bin/node", synapPath: "/opt/node/bin/synap", searchPath: "/Users/a/.hermes/bin:/opt/homebrew/bin:relative" }
    );
    expect(spec.label).toBe(WAKER_LABEL);
    expect(spec.programArguments).toEqual(["/opt/node/bin/node", "/opt/node/bin/synap", "waker", "--protocols", "work-folder"]);
    const dirs = spec.environment.PATH!.split(":");
    expect(dirs[0]).toBe("/opt/node/bin");
    expect(dirs).toContain("/Users/a/.hermes/bin");
    expect(dirs).not.toContain("relative");
    expect(Object.keys(spec.environment).sort()).toEqual(["HOME", "PATH"]);
    expect(spec.logPath).toBe(path.join("/Users/a", ".synap", "waker", "waker.log"));
  });
});

describe("the waker's poll interval stays inside its lease", () => {
  const parse = (raw: string | undefined, fallback: number) =>
    raw === undefined ? fallback : raw.endsWith("m") ? Number(raw.slice(0, -1)) * 60_000 : Number(raw.replace(/s$/, "")) * 1000;
  it("5s to 60s pass; 0, 4s and 3m are refused with why", () => {
    expect(parseWakerInterval(undefined, parse)).toBe(30_000);
    expect(parseWakerInterval("5s", parse)).toBe(5_000);
    expect(parseWakerInterval("60s", parse)).toBe(60_000);
    for (const bad of ["0s", "4s", "3m"]) expect(() => parseWakerInterval(bad, parse)).toThrow(/outside 5s to 60s/);
  });
});

describe("the long-poll (plan c9b5b7ac D2a, backend#2157)", () => {
  const T1 = "2026-12-18T10:00:01.000Z";
  const T2 = "2026-12-18T10:00:51.000Z";
  const T3 = "2026-12-18T10:01:41.000Z";
  type Answer = { list: WakeList; nextSince: string } | { status: number; body?: unknown };
  /** A pod with the long-poll: each `/wakes/wait` gets the next answer; the plain list must never be read. */
  function longPollPod(answers: Answer[]) {
    const urls: string[] = [];
    let i = 0;
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (!url.includes("/wakes/wait")) throw new Error(`the plain list was read on a long-poll pod: ${url}`);
      const a = answers[Math.min(i++, answers.length - 1)]!;
      if ("status" in a) return new Response(JSON.stringify(a.body ?? { error: "x" }), { status: a.status });
      return new Response(JSON.stringify({ ...a.list, wait: { status: "changed", nextSince: a.nextSince, waitedSeconds: 3 } }), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchImpl, urls };
  }
  const handed = (s: { signalAt?: string | null } = {}) =>
    list({ agents: [{ agentUserId: "a-1", name: "agent a-1", sessions: [{ id: "s-1", handedAt: T1, signalAt: null, ...s }] }] });
  const mk = (
    fetchImpl: typeof fetch,
    o: {
      now?: () => number;
      refused?: (n: string) => ReadonlySet<string>;
      ended?: (n: string, lp: boolean) => ReadonlyMap<string, string>;
      launched?: (n: string, since: number) => ReadonlySet<string>;
      startWorker?: () => { done: Promise<number | null> };
    } = {}
  ) => {
    const lines: string[] = [];
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl,
      saved: () => new Map([["a-1", "hermes"]]),
      startWorker: () => ({ done: Promise.resolve(0) }),
      say: (l) => lines.push(l),
      ...o,
    });
    return { w, lines };
  };

  it("long-polls with the pod's cursor: the first call answers at once, each next one passes `since` = the last nextSince", async () => {
    const p = longPollPod([
      { list: handed(), nextSince: T1 },
      { list: handed(), nextSince: T2 },
      { list: handed(), nextSince: T3 },
    ]);
    const { w } = mk(p.fetchImpl);
    for (let i = 0; i < 3; i++) {
      expect((await w.tick()).longPoll).toBe(true);
      await w.waitForWorkers();
    }
    expect(p.urls).toEqual([
      "https://p/api/hub/computers/me/wakes/wait?waitSeconds=1",
      `https://p/api/hub/computers/me/wakes/wait?waitSeconds=50&since=${encodeURIComponent(T1)}`,
      `https://p/api/hub/computers/me/wakes/wait?waitSeconds=50&since=${encodeURIComponent(T2)}`,
    ]);
  });

  it("no timed re-wake on a long-poll pod: the same work after REWAKE_MS starts nothing; a moved mark starts it at once", async () => {
    let t = 1_000_000;
    const p = longPollPod([
      { list: handed(), nextSince: T1 },
      { list: handed(), nextSince: T2 },
      { list: handed({ signalAt: T3 }), nextSince: T3 },
    ]);
    // Its worker launched a run of s-1.
    const { w } = mk(p.fetchImpl, { now: () => t, launched: () => new Set(["s-1"]) });
    expect((await w.tick()).started).toEqual(["hermes"]);
    await w.waitForWorkers();
    t += REWAKE_MS;
    expect((await w.tick()).started).toEqual([]);
    expect((await w.tick()).started).toEqual(["hermes"]);
  });

  it("a session its worker launched no run of (it failed, no account had room) is retried after REWAKE_MS, also on a long-poll pod", async () => {
    let t = 1_000_000;
    const p = longPollPod([
      { list: handed(), nextSince: T1 },
      { list: handed(), nextSince: T2 },
    ]);
    const { w } = mk(p.fetchImpl, { now: () => t, launched: () => new Set() });
    expect((await w.tick()).started).toEqual(["hermes"]);
    await w.waitForWorkers();
    t += REWAKE_MS - 1;
    expect((await w.tick()).started).toEqual([]);
    t += 1;
    expect((await w.tick()).started).toEqual(["hermes"]);
    // Its state could not be read: what it launched cannot be told, so it is retried too.
    const unread = mk(longPollPod([{ list: handed(), nextSince: T1 }]).fetchImpl, {
      now: () => t,
      launched: () => {
        throw new Error("state.json is not JSON");
      },
    }).w;
    await unread.tick();
    await unread.waitForWorkers();
    t += REWAKE_MS;
    expect((await unread.tick()).started).toEqual(["hermes"]);
  });

  it("a pod that answers at once with the same cursor, or a timeout that did not wait, is not paced: the loop waits its interval", async () => {
    const p = longPollPod([
      { list: handed(), nextSince: T1 },
      { list: handed(), nextSince: T1 },
      { list: handed(), nextSince: T2 },
    ]);
    const { w } = mk(p.fetchImpl);
    expect((await w.tick()).paced).toBe(true);
    expect((await w.tick()).paced).toBe(false); // changed, cursor did not move
    expect((await w.tick()).paced).toBe(true);
    const at = (wait: object) =>
      mk((async () => new Response(JSON.stringify({ ...handed(), wait }), { status: 200 })) as unknown as typeof fetch).w.tick();
    expect((await at({ status: "timeout", nextSince: T1, waitedSeconds: 0 })).paced).toBe(false);
    expect((await at({ status: "timeout", nextSince: T1, waitedSeconds: 50 })).paced).toBe(true);
  });

  it("a worker that exits ends the long-poll in flight: what its end changed is asked for at once", async () => {
    let calls = 0;
    let aborted = false;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      if (++calls === 1) {
        return new Response(JSON.stringify({ ...handed(), wait: { status: "changed", nextSince: T1, waitedSeconds: 1 } }), { status: 200 });
      }
      return new Promise<Response>((_r, reject) =>
        init!.signal!.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        })
      );
    }) as unknown as typeof fetch;
    let finish: (c: number) => void = () => {};
    const { w } = mk(fetchImpl, { startWorker: () => ({ done: new Promise<number | null>((r) => (finish = r)) }) });
    expect((await w.tick()).started).toEqual(["hermes"]);
    const second = w.tick(); // waits for news
    await new Promise((r) => setTimeout(r, 10));
    finish(0);
    expect(await second).toEqual({ wakesAgents: true, started: [], longPoll: true, paced: true });
    expect(aborted).toBe(true);
  });

  it("the same work on an older pod is re-woken after REWAKE_MS, as before", async () => {
    let t = 1_000_000;
    const { w } = mk(pod([handed()]).fetchImpl, { now: () => t });
    expect((await w.tick()).started).toEqual(["hermes"]);
    await w.waitForWorkers();
    t += REWAKE_MS;
    const r = await w.tick();
    expect(r.longPoll).toBe(false);
    expect(r.started).toEqual(["hermes"]);
  });

  it("the ended stamps are read as standing on a long-poll pod, lapsing on an older one", async () => {
    const seen: boolean[] = [];
    const ended = (_n: string, lp: boolean) => (seen.push(lp), new Map<string, string>());
    await mk(longPollPod([{ list: handed(), nextSince: T1 }]).fetchImpl, { ended }).w.tick();
    await mk(pod([handed()]).fetchImpl, { ended }).w.tick();
    expect(seen).toEqual([true, false]);
  });

  it("a session its worker refused wakes the agent again once the refusal is gone, with no timed re-wake", async () => {
    let refusedNow = new Set<string>();
    const p = longPollPod([{ list: handed(), nextSince: T1 }]);
    const { w } = mk(p.fetchImpl, { refused: () => refusedNow });
    expect((await w.tick()).started).toEqual(["hermes"]);
    await w.waitForWorkers();
    refusedNow = new Set(["s-1"]); // its worker refused it (no agent GitHub access)
    expect((await w.tick()).started).toEqual([]);
    refusedNow = new Set(); // the App is on this computer now
    expect((await w.tick()).started).toEqual(["hermes"]);
  });

  it("a pod without it (its key fence's 403 GRANT_DOOR_UNSUPPORTED, 404 or 405) is polled on its plain list, said once, and asked again after an hour", async () => {
    // The 403 every current pod answers a computer's scoped key on a door its fence does not list (backend auth.ts).
    const fenced = () =>
      new Response(JSON.stringify({ error: "This door does not support scoped keys yet: its reads are not bounded by a grant, so no permission opens it to this key (there is nothing to ask for). Use a door that does, for example the ask, orient or find tools.", code: "GRANT_DOOR_UNSUPPORTED" }), { status: 403 });
    for (const older of [fenced, () => new Response("", { status: 404 }), () => new Response("", { status: 405 })]) {
      let t = 1_000_000;
      const urls: string[] = [];
      const fetchImpl = (async (url: string) => {
        urls.push(url.replace("https://p/api/hub/computers/me", ""));
        return url.includes("/wakes/wait") ? older() : new Response(JSON.stringify(handed()), { status: 200 });
      }) as unknown as typeof fetch;
      const { w, lines } = mk(fetchImpl, { now: () => t });
      await w.tick();
      t += 60_000;
      await w.tick();
      t += WAKER_LONG_POLL_REPROBE_MS;
      await w.tick();
      expect(urls).toEqual(["/wakes/wait?waitSeconds=1", "/wakes", "/wakes", "/wakes/wait?waitSeconds=1", "/wakes"]);
      expect(lines.filter((l) => l.includes("no long-poll"))).toHaveLength(1);
    }
  });

  it("an answer with no cursor, a refusal or a too-old synap THROWS: never read as a list", async () => {
    const one = (a: Answer | { status: number; body: unknown }) => waitWakeList("https://p", "k", null, longPollPod([a as Answer]).fetchImpl);
    await expect(one({ status: 200, body: handed() })).rejects.toThrow(/no wait cursor/);
    await expect(one({ status: 403, body: { code: "NOT_A_COMPUTER", error: "Only a computer" } })).rejects.toThrow(/refused the waker \(403/);
    // Only the key fence's own refusal means "no long-poll here".
    expect(await one({ status: 403, body: { error: "x", code: "GRANT_DOOR_UNSUPPORTED" } })).toBeNull();
    await expect(one({ status: 426, body: { code: "cli_outdated", minimum: "1.13.1", current: "1.12.0" } })).rejects.toBeInstanceOf(CliOutdatedError);
  });

  it("the loop asks again at once after a long-poll that waited itself, after its interval otherwise", async () => {
    const slept: number[] = [];
    const stop = new AbortController();
    const results = [true, false];
    await runWakerLoop({
      waker: {
        tick: async () => ({ wakesAgents: true, started: [], longPoll: true, paced: results.shift() }),
        waitForWorkers: async () => {},
        stopWorkers: async () => {},
      },
      intervalMs: 30_000,
      signal: stop.signal,
      log: () => {},
      sleep: async (ms) => {
        slept.push(ms);
        if (slept.length === 2) stop.abort();
      },
    });
    expect(slept).toEqual([WAKER_LONG_POLL_GAP_MS, 30_000]);
  });
});

describe("runWakerLoop: a stop is prompt and ends the workers it started", () => {
  it("SIGTERM during the wait ends the loop at once and stops the workers", async () => {
    const stop = new AbortController();
    const calls: string[] = [];
    const loop = runWakerLoop({
      waker: {
        tick: async () => {
          calls.push("tick");
          return { wakesAgents: true, started: [] };
        },
        waitForWorkers: async () => void calls.push("wait"),
        stopWorkers: async () => void calls.push("stopWorkers"),
      },
      intervalMs: 60_000,
      signal: stop.signal,
      log: () => {},
    });
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    stop.abort();
    await loop;
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(calls).toEqual(["tick", "stopWorkers"]);
  });

  it("--once waits for the workers it started; a failed poll throws", async () => {
    const calls: string[] = [];
    const waker = {
      tick: async () => ({ wakesAgents: true, started: ["a"] }),
      waitForWorkers: async () => void calls.push("wait"),
      stopWorkers: async () => void calls.push("stopWorkers"),
    };
    await runWakerLoop({ waker, intervalMs: 30_000, once: true, signal: new AbortController().signal, log: () => {} });
    expect(calls).toEqual(["wait"]);
    const failing = { ...waker, tick: async () => Promise.reject(new Error("pod down")) };
    await expect(
      runWakerLoop({ waker: failing, intervalMs: 30_000, once: true, signal: new AbortController().signal, log: () => {} })
    ).rejects.toThrow("pod down");
  });

  it("stopWorkers asks each running worker to end and waits for it", async () => {
    let finish: (c: number) => void = () => {};
    const stopped: string[] = [];
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: pod([list({ agents: [agent("a-1", ["s-1"])] })]).fetchImpl,
      saved: () => new Map([["a-1", "hermes"]]),
      startWorker: (name) => ({
        done: new Promise<number | null>((r) => (finish = r)),
        stop: () => {
          stopped.push(name);
          finish(143);
        },
      }),
      say: () => {},
    });
    await w.tick();
    await w.stopWorkers();
    expect(stopped).toEqual(["hermes"]);
  });

  it("an agent whose work the pod cannot read is said once while it lasts", async () => {
    const lines: string[] = [];
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: pod([list({ unreadable: ["a-7"] }), list({ unreadable: ["a-7"] }), list(), list({ unreadable: ["a-7"] })]).fetchImpl,
      saved: () => new Map(),
      startWorker: () => ({ done: Promise.resolve(0) }),
      say: (l) => lines.push(l),
    });
    for (let i = 0; i < 4; i++) await w.tick();
    expect(lines.filter((l) => l.includes("a-7"))).toHaveLength(2);
  });
});

describe("a worker's log never leaves the waker's folder", () => {
  it("a name with a path or leading dots becomes a plain file name", () => {
    expect(workerLogName("hermes-ct112")).toBe("hermes-ct112.log");
    expect(workerLogName("../../.ssh/authorized_keys")).not.toMatch(/\//);
    expect(workerLogName("..")).toBe("_.log");
    expect(path.basename(workerLogName("a/b c"))).toBe(workerLogName("a/b c"));
  });
});

describe("the waker's service on Linux: a systemd user unit (CT112)", () => {
  const spec = () =>
    buildWakerServiceSpec({}, { home: "/home/a b", nodePath: "/usr/bin/node", synapPath: "/opt/synap/index.js", searchPath: "/usr/bin" });

  it("the unit runs this synap's waker with its environment, restarts it, and appends to the waker's log", () => {
    const unit = renderWakerUnit(spec());
    expect(unit).toContain("ExecStart=/usr/bin/node /opt/synap/index.js waker");
    // Every ExecStart word, the first included, escapes $ (systemd expands it there).
    expect(renderWakerUnit({ ...spec(), programArguments: ["/x$y/node", "a$b"] })).toContain('ExecStart="/x$$y/node" "a$$b"');
    expect(unit).toContain('WorkingDirectory="/home/a b"');
    expect(unit).toContain('Environment="HOME=/home/a b"');
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("StandardOutput=append:/home/a b/.synap/waker/waker.log");
    expect(unit).toContain("WantedBy=default.target");
    expect(systemdWord("50%$x")).toBe('"50%%$$x"');
    // Environment= never expands $: escaping it there would write a literal $$ into the value.
    expect(systemdWord("50%$x", false)).toBe('"50%%$x"');
    expect(renderWakerUnit({ ...spec(), environment: { PATH: "/a$b" } })).toContain('Environment="PATH=/a$b"');
  });

  function fakeSystem(linger = "no") {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-home-"));
    const calls: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "loginctl") return { code: 0, stdout: `${linger}\n`, stderr: "" };
      if (args.includes("show")) return { code: 0, stdout: "ActiveState=active\nMainPID=4242\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    return { deps: { home, user: "a", run }, calls, home };
  }

  it("install writes the unit, enables and starts it, says when it would stop at logout; a second install changes nothing", async () => {
    const { deps, calls, home } = fakeSystem("no");
    const s = { ...spec(), logPath: path.join(home, ".synap", "waker", "waker.log") };
    const r = await installLinuxWaker(s, deps);
    expect(r).toMatchObject({ action: "installed", lingers: false });
    expect(fs.readFileSync(wakerUnitPath(home), "utf8")).toBe(renderWakerUnit(s));
    expect(calls).toEqual([
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${WAKER_UNIT}`,
      "loginctl show-user a --property=Linger --value",
    ]);
    calls.length = 0;
    expect((await installLinuxWaker(s, deps)).action).toBe("unchanged");
    expect(calls.some((c) => c.includes("restart"))).toBe(false);
    expect((await installLinuxWaker({ ...s, programArguments: [...s.programArguments, "--protocols", "code"] }, deps)).action).toBe("updated");
    expect(calls).toContain(`systemctl --user restart ${WAKER_UNIT}`);
  });

  it("a systemctl that fails stops the install with its own words", async () => {
    const { deps, home } = fakeSystem();
    const failing = { ...deps, run: async () => ({ code: 1, stdout: "", stderr: "Failed to connect to bus" }) };
    await expect(installLinuxWaker({ ...spec(), logPath: path.join(home, "w.log") }, failing)).rejects.toThrow(/Failed to connect to bus/);
  });

  it("status reads the unit's state and pid; uninstall disables it and removes the unit", async () => {
    const { deps, calls, home } = fakeSystem("yes");
    expect(await linuxWakerStatus(deps)).toBeNull();
    await installLinuxWaker({ ...spec(), logPath: path.join(home, "w.log") }, deps);
    expect(await linuxWakerStatus(deps)).toEqual({ state: "active", pid: 4242 });
    expect(await uninstallLinuxWaker(deps)).toBe(true);
    expect(fs.existsSync(wakerUnitPath(home))).toBe(false);
    expect(calls).toContain(`systemctl --user disable --now ${WAKER_UNIT}`);
    expect(await uninstallLinuxWaker(deps)).toBe(false);
  });

  it("any other platform is told the command to keep running, in the waker's own words", () => {
    expect(wakerNotSupportedMessage("win32", spec())).toMatch(/^`synap waker install` sets up a service on macOS \(launchd\) and Linux/);
    expect(wakerNotSupportedMessage("win32", spec())).toContain("/usr/bin/node /opt/synap/index.js waker");
  });
});

// ─── one install command, then everything from pod admin (decision 6d3306dd) ──

/** A Mac whose launchctl records every call; `loaded` labels answer `print`. */
function fakeMac(loaded: string[] = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-mac-"));
  const calls: string[] = [];
  const service: ServiceDeps = {
    home,
    uid: 501,
    platform: "darwin",
    sleep: async () => {},
    launchctl: async (args) => {
      calls.push(args.join(" "));
      // A booted-out service is no longer loaded (as launchd answers).
      if (args[0] === "bootout") loaded = loaded.filter((l) => !args[1]?.endsWith(`/${l}`));
      if (args[0] === "print") return loaded.some((l) => args[1]?.endsWith(`/${l}`)) ? { code: 0, stdout: "state = running\n\tpid = 7\n", stderr: "" } : { code: 113, stdout: "", stderr: "not found" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { home, calls, service };
}

const GLOBAL_SYNAP = "/usr/local/lib/node_modules/@synap-core/cli/dist/index.js";
const NPX_SYNAP = "/Users/a/.npm/_npx/0123abcd/node_modules/@synap-core/cli/dist/index.js";

function installDeps(service: ServiceDeps, over: Partial<WakerInstallDeps> = {}) {
  const lines: string[] = [];
  const asked: string[] = [];
  const d: WakerInstallDeps = {
    service,
    synapPath: GLOBAL_SYNAP,
    nodePath: "/usr/local/bin/node",
    searchPath: "/usr/bin",
    computer: async () => ({ podUrl: "https://pod.example.test", computerKey: "computer-key" }),
    fetchImpl: (async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify(list()), { status: 200 });
    }) as unknown as typeof fetch,
    say: (l) => lines.push(l),
    open: () => {},
    ...over,
  };
  return { d, lines, asked };
}

describe("synap init installs the waker by default (installWakerAfterInit)", () => {
  it("a globally installed synap: the waker's login service is installed and started, after the pod knows this computer", async () => {
    const mac = fakeMac();
    const { d, lines, asked } = installDeps(mac.service);
    expect(await installWakerAfterInit(d)).toBe("installed");
    expect(asked).toEqual(["https://pod.example.test/api/hub/computers/me/wakes"]);
    expect(fs.existsSync(plistPathFor(mac.home, WAKER_LABEL))).toBe(true);
    expect(mac.calls).toContain(`bootstrap gui/501 ${plistPathFor(mac.home, WAKER_LABEL)}`);
    expect(lines.join("\n")).toContain("The waker now runs as a login service on this Mac");
  });

  it("from npx's cache: installs nothing and says the one global install, in checkSynapEntry's words", async () => {
    const mac = fakeMac();
    const { d, lines, asked } = installDeps(mac.service, { synapPath: NPX_SYNAP });
    expect(await installWakerAfterInit(d)).toBe("not-installed");
    expect(mac.calls).toEqual([]);
    expect(asked).toEqual([]);
    expect(lines.join("\n")).toContain("Install it first (npm install -g @synap-core/cli), then run `synap waker install` again.");
  });

  it("a pod that refuses: said, never init's failure, nothing installed", async () => {
    const mac = fakeMac();
    const { d, lines } = installDeps(mac.service, {
      fetchImpl: (async () => new Response(JSON.stringify({ code: "NOT_A_COMPUTER", error: "not a computer key" }), { status: 403 })) as unknown as typeof fetch,
    });
    expect(await installWakerAfterInit(d)).toBe("failed");
    expect(mac.calls).toEqual([]);
    expect(lines.join("\n")).toMatch(/The waker was not installed: .*not a computer key.*synap waker install/);
  });

  it("a waker service already installed with --protocols: init's refresh keeps them (4f2aecf8), on a Mac and on Linux", async () => {
    const mac = fakeMac();
    const ctx = (home: string) => ({ home, nodePath: "/usr/local/bin/node", synapPath: GLOBAL_SYNAP, searchPath: "/usr/bin" });
    fs.mkdirSync(path.dirname(plistPathFor(mac.home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(plistPathFor(mac.home, WAKER_LABEL), renderPlist(buildWakerServiceSpec({ protocols: "work-folder" }, ctx(mac.home))));
    expect(await installWakerAfterInit(installDeps(mac.service).d)).toBe("installed");
    expect(parsePlist(fs.readFileSync(plistPathFor(mac.home, WAKER_LABEL), "utf8")).programArguments.slice(2)).toEqual(["waker", "--protocols", "work-folder"]);

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-linux-protocols-"));
    fs.mkdirSync(path.dirname(wakerUnitPath(home)), { recursive: true });
    fs.writeFileSync(wakerUnitPath(home), renderWakerUnit(buildWakerServiceSpec({ protocols: "code" }, ctx(home))));
    const run = async () => ({ code: 0, stdout: "yes\n", stderr: "" });
    const { d } = installDeps({ home, uid: 1000, platform: "linux", launchctl: async () => ({ code: 1, stdout: "", stderr: "" }) }, { run, user: "a" });
    expect(await installWakerAfterInit(d)).toBe("installed");
    expect(fs.readFileSync(wakerUnitPath(home), "utf8")).toMatch(/^ExecStart=\S+ \S+ waker --protocols code$/m);
  });

  it("a per-agent worker service beside it is retired: stopped, kept under ~/.synap/retired/, said (ac021115)", async () => {
    const label = "live.synap.worker-mac";
    const mac = fakeMac([label]);
    const file = plistPathFor(mac.home, label);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      renderPlist({
        label,
        agent: "claude-code",
        programArguments: ["/n/node", "/Users/a/.nvm/versions/node/v22/bin/synap", "worker", "--agent", "claude-code", "--protocols", "work-folder"],
        environment: { HOME: mac.home },
        workingDirectory: mac.home,
        logPath: "/l/worker.log",
      })
    );
    const { d, lines } = installDeps(mac.service, { startable: (a) => a === "claude-code" });
    expect(await installWakerAfterInit(d)).toBe("installed");
    expect(mac.calls).toContain(`bootout gui/501/${label}`);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(path.join(mac.home, ".synap", "retired")).some((f) => f.endsWith(`-${label}.plist`))).toBe(true);
    expect(lines.join("\n")).toContain(`Retired the old worker service ${label} (agent claude-code): the waker starts this computer's agents now.`);
    expect(fs.existsSync(plistPathFor(mac.home, WAKER_LABEL))).toBe(true);
  });

  it("\"Wakes agents\" off: the worker service is KEPT (its agent would have nothing to start it), and said", async () => {
    const label = "live.synap.worker-mac";
    const mac = fakeMac([label]);
    const file = plistPathFor(mac.home, label);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      renderPlist({
        label,
        agent: "claude-code",
        programArguments: ["/n/node", "/Users/a/.nvm/versions/node/v22/bin/synap", "worker", "--agent", "claude-code"],
        environment: { HOME: mac.home },
        workingDirectory: mac.home,
        logPath: "/l/worker.log",
      })
    );
    const { d, lines } = installDeps(mac.service, {
      startable: () => true,
      fetchImpl: (async () => new Response(JSON.stringify(list({ wakesAgents: false })), { status: 200 })) as unknown as typeof fetch,
    });
    expect(await installWakerAfterInit(d)).toBe("installed");
    expect(mac.calls).not.toContain(`bootout gui/501/${label}`);
    expect(fs.existsSync(file)).toBe(true);
    expect(lines.join("\n")).toContain(`Kept the old worker service ${label} (agent claude-code) for now: "Wakes agents" is off for CT112`);
  });

  it("on Linux: the systemd user unit", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-linux-"));
    const calls: string[] = [];
    const run = async (cmd: string, args: string[]) => (calls.push(`${cmd} ${args.join(" ")}`), { code: 0, stdout: "yes\n", stderr: "" });
    const { d } = installDeps({ home, uid: 1000, platform: "linux", launchctl: async () => ({ code: 1, stdout: "", stderr: "" }) }, { run, user: "a" });
    expect(await installWakerAfterInit(d)).toBe("installed");
    expect(fs.existsSync(wakerUnitPath(home))).toBe(true);
    expect(calls).toContain(`systemctl --user enable --now ${WAKER_UNIT}`);
  });
});

describe("synap update restarts the waker service (restartWakerService)", () => {
  it("a Mac whose waker runs: launchctl kickstart -k, so the new version starts now", async () => {
    const mac = fakeMac([WAKER_LABEL]);
    fs.mkdirSync(path.dirname(plistPathFor(mac.home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(plistPathFor(mac.home, WAKER_LABEL), "<plist/>");
    expect(await restartWakerService({ service: mac.service })).toBe("restarted");
    expect(mac.calls).toContain(`kickstart -k gui/501/${WAKER_LABEL}`);
  });

  it("no waker service installed: none, and nothing is kickstarted; installed but stopped: stopped", async () => {
    const mac = fakeMac();
    expect(await restartWakerService({ service: mac.service })).toBe("none");
    expect(mac.calls).toEqual([]);
    fs.mkdirSync(path.dirname(plistPathFor(mac.home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(plistPathFor(mac.home, WAKER_LABEL), "<plist/>");
    expect(await restartWakerService({ service: mac.service })).toBe("stopped");
    expect(mac.calls.some((c) => c.startsWith("kickstart"))).toBe(false);
  });

  it("Linux: systemctl --user restart when the unit is there, none when it is not", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-linux-"));
    const calls: string[] = [];
    const run = async (cmd: string, args: string[]) => (calls.push(`${cmd} ${args.join(" ")}`), { code: 0, stdout: "", stderr: "" });
    const service: ServiceDeps = { home, uid: 1000, platform: "linux", launchctl: async () => ({ code: 1, stdout: "", stderr: "" }) };
    expect(await restartWakerService({ service, run })).toBe("none");
    fs.mkdirSync(path.dirname(wakerUnitPath(home)), { recursive: true });
    fs.writeFileSync(wakerUnitPath(home), "[Unit]\n");
    expect(await restartWakerService({ service, run })).toBe("restarted");
    expect(calls).toEqual([`systemctl --user restart ${WAKER_UNIT}`]);
  });
});

describe("the waker runs the host runner beside its poll, the one that adds agents", () => {
  it.skipIf(process.getuid?.() === 0)("its lease is on the computer's key and names agent_add, cli_update and script_once; while it runs its pid is written, then removed", async () => {
    const leases: Array<{ auth: string; body: Record<string, unknown> }> = [];
    let pidWhileLeasing: number | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (String(url).endsWith("/api/hub/host-jobs/lease")) {
          leases.push({ auth: (init.headers as Record<string, string>).Authorization!, body: JSON.parse(String(init.body)) });
          pidWhileLeasing = (JSON.parse(fs.readFileSync(wakerHostPidFile(os.homedir()), "utf8")) as { pid: number }).pid;
        }
        return new Response(JSON.stringify({ job: null }), { status: 200 });
      })
    );
    try {
      const run = await startWakerHostRunner("https://pod.example.test", "computer-key", { manifest: async () => undefined }, () => {});
      expect(run).toBeTypeOf("function");
      await run!(true, new AbortController().signal);
      expect(leases).toHaveLength(1);
      expect(leases[0]).toMatchObject({ auth: "Bearer computer-key", body: { jobKinds: ["agent_add", "cli_update", "script_once"] } });
      expect(pidWhileLeasing).toBe(process.pid);
      expect(fs.existsSync(wakerHostPidFile(os.homedir()))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the waker is the computer's ONE host runner (its lease never waits behind a worker's)", () => {
  it("a worker the waker started, or any worker while a waker's host runner is alive, runs no host runner", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-one-host-"));
    expect(wakerRunsHostJobs({}, home)).toBeNull();
    expect(wakerRunsHostJobs({ [WAKER_HOSTS_ENV]: "1" }, home)).toMatch(/the waker that started this worker/);

    const waker = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      fs.mkdirSync(path.dirname(wakerHostPidFile(home)), { recursive: true });
      fs.writeFileSync(wakerHostPidFile(home), JSON.stringify({ pid: waker.pid, startedAt: processStartedAt(waker.pid!) ?? Date.now() }));
      expect(wakerRunsHostJobs({}, home)).toBe(`the waker (pid ${waker.pid}) runs this computer's host jobs`);
      // The same pid, started at another time: another program now holds it, not the waker.
      fs.writeFileSync(wakerHostPidFile(home), JSON.stringify({ pid: waker.pid, startedAt: Date.now() - 3_600_000 }));
      expect(wakerRunsHostJobs({}, home)).toBeNull();
      // …unless it still runs the command recorded with it: a start the wall clock moved (a clock step), not another program.
      fs.writeFileSync(wakerHostPidFile(home), JSON.stringify({ pid: waker.pid, startedAt: Date.now() - 3_600_000, command: processCommand(waker.pid!) }));
      expect(wakerRunsHostJobs({}, home)).toBe(`the waker (pid ${waker.pid}) runs this computer's host jobs`);
      fs.writeFileSync(wakerHostPidFile(home), JSON.stringify({ pid: waker.pid, startedAt: Date.now() - 3_600_000, command: "not-the-waker" }));
      expect(wakerRunsHostJobs({}, home)).toBeNull();
    } finally {
      waker.kill("SIGKILL");
    }
  });

  it("a worker whose host runner started before the waker's stops leasing once the waker's runner is up, and leases again after it", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-late-"));
    const logs: string[] = [];
    let leases = 0;
    let pass = 0;
    const stop = new AbortController();
    const waker = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      await serveHost(
        { hub: { lease: async () => (leases++, null) }, log: (l: string) => logs.push(l) } as unknown as RunnerDeps,
        {
          idleMs: 0,
          errorWaitMs: 0,
          leaseWaitSeconds: 0,
          signal: stop.signal,
          yieldTo: () => wakerRunsHostJobs({}, home),
          sleep: async () => {
            pass++;
            // After the worker's first lease, the waker comes up (at login, or after `synap update`).
            if (pass === 1) {
              fs.mkdirSync(path.dirname(wakerHostPidFile(home)), { recursive: true });
              fs.writeFileSync(wakerHostPidFile(home), JSON.stringify({ pid: waker.pid, startedAt: processStartedAt(waker.pid!) ?? Date.now() }));
            }
            // A few passes later the waker stops.
            if (pass === 4) fs.rmSync(wakerHostPidFile(home));
            if (pass === 5) stop.abort();
          },
        }
      );
    } finally {
      waker.kill("SIGKILL");
    }
    // Leased on pass 1, nothing on passes 2-4 while the waker hosted, again on pass 5.
    expect(leases).toBe(2);
    expect(logs).toContain(`the waker (pid ${waker.pid}) runs this computer's host jobs; this runner leases nothing while it does`);
    expect(logs).toContain("no other host runner runs here now: this runner leases again");
  });

  it("a waker service file alone, or the pid of a waker that is gone, is no host runner: the worker runs one (63908b7c)", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-no-host-"));
    fs.mkdirSync(path.dirname(plistPathFor(home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(plistPathFor(home, WAKER_LABEL), "<plist/>");
    fs.mkdirSync(path.dirname(wakerUnitPath(home)), { recursive: true });
    fs.writeFileSync(wakerUnitPath(home), "[Unit]\n");
    expect(wakerRunsHostJobs({}, home)).toBeNull();

    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => gone.once("exit", r));
    fs.mkdirSync(path.dirname(wakerHostPidFile(home)), { recursive: true });
    fs.writeFileSync(wakerHostPidFile(home), String(gone.pid));
    expect(wakerRunsHostJobs({}, home)).toBeNull();
  });

  it("every worker the waker starts carries the mark in its environment", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-spawn-"));
    const script = path.join(home, "fake-synap.mjs");
    fs.writeFileSync(script, `process.stdout.write("hosts=" + process.env.${WAKER_HOSTS_ENV} + " args=" + process.argv.slice(2).join(" "));\n`);
    const w = spawnWorker("reviewer", [], { nodePath: process.execPath, synapPath: script, home, wakerHosts: true });
    expect(await w.done).toBe(0);
    expect(fs.readFileSync(path.join(home, ".synap", "waker", "reviewer.log"), "utf8")).toBe("hosts=1 args=worker --agent reviewer --once");
  });

  it("a waker whose host runner did not start never sets the mark, even one it inherited: its workers host", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-spawn-nohost-"));
    const script = path.join(home, "fake-synap.mjs");
    fs.writeFileSync(script, `process.stdout.write("hosts=" + process.env.${WAKER_HOSTS_ENV});\n`);
    vi.stubEnv(WAKER_HOSTS_ENV, "1");
    try {
      const w = spawnWorker("reviewer", [], { nodePath: process.execPath, synapPath: script, home, wakerHosts: false });
      expect(await w.done).toBe(0);
      expect(fs.readFileSync(path.join(home, ".synap", "waker", "reviewer.log"), "utf8")).toBe("hosts=undefined");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a worker that stops before the work says why: in the waker's log and in the session's room (finding e538c0b8)", () => {
  const PIN_LINE =
    "This computer has not accepted codex's new command yet: /bin/codex exec {prompt} → /bin/codex exec --skip-git-repo-check {prompt}. Accept it with `synap worker accept --agent codex --expect 0123abcd4567` on this computer.";
  const wakerFor = (
    exits: Array<{ code: number | null; err: string | null }>,
    tellRoom?: (n: string, s: string, l: string, k: string) => Promise<void>,
    launched: (name: string, sinceMs: number) => ReadonlySet<string> = () => new Set()
  ) => {
    const lines: string[] = [];
    const started: Array<{ trustedFolders?: string[] | null; wokenFor?: { name: string; sessions: string[] } } | undefined> = [];
    let i = 0;
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: pod([list({ computer: { id: "m-1", name: "Antoine's Mac" }, agents: [{ agentUserId: "a-1", name: "Codex", sessions: [{ id: "s-1" }, { id: "s-2" }] }] })]).fetchImpl,
      saved: () => new Map([["a-1", "codex"]]),
      startWorker: (_name, run) => {
        started.push(run);
        const e = exits[Math.min(i++, exits.length - 1)]!;
        return { done: Promise.resolve(e.code), lastError: () => e.err };
      },
      now: () => Date.now() + i * REWAKE_MS * 2,
      say: (l) => lines.push(l),
      tellRoom,
      launched,
    });
    return { w, lines, started };
  };

  it("exit 1: the log names its last stderr line, and each session it was woken for hears it once, as the agent", async () => {
    const posts: Array<{ name: string; sessionId: string; line: string; key: string }> = [];
    const { w, lines, started } = wakerFor([{ code: 1, err: PIN_LINE }], async (name, sessionId, line, key) => void posts.push({ name, sessionId, line, key }));
    await w.tick();
    await w.waitForWorkers();
    // The worker is told who it was woken for (it says an approved new command in those rooms).
    expect(started[0]?.wokenFor).toEqual({ name: "Codex", sessions: ["s-1", "s-2"] });
    expect(lines).toContain(`codex's worker exited 1: ${PIN_LINE}`);
    expect(posts.map((p) => [p.name, p.sessionId, p.line])).toEqual([
      ["codex", "s-1", `Codex did not start on Antoine's Mac: ${PIN_LINE}`],
      ["codex", "s-2", `Codex did not start on Antoine's Mac: ${PIN_LINE}`],
    ]);
    expect(new Set(posts.map((p) => p.key)).size).toBe(2);
  });

  it("the same failure on a later wake posts with the same key (one line in the room, never one per wake)", async () => {
    const keys: string[] = [];
    const { w } = wakerFor([{ code: 1, err: PIN_LINE }], async (_n, sessionId, _l, key) => void (sessionId === "s-1" && keys.push(key)));
    await w.tick();
    await w.waitForWorkers();
    await w.tick(); // REWAKE_MS later: woken again for follow-ups, fails the same way
    await w.waitForWorkers();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("a clean exit, a stop (no code) or a failure that said nothing posts nothing; a failed post is said, never thrown", async () => {
    const posted: string[] = [];
    for (const e of [{ code: 0, err: "noise" }, { code: null, err: "killed" }, { code: 1, err: null }]) {
      const { w } = wakerFor([e], async (_n, s) => void posted.push(s));
      await w.tick();
      await w.waitForWorkers();
    }
    expect(posted).toEqual([]);
    const { w, lines } = wakerFor([{ code: 1, err: "boom" }], async () => {
      throw new Error("post refused: 403");
    });
    await w.tick();
    await w.waitForWorkers();
    expect(lines).toContain("codex's worker exited 1: boom");
    expect(lines).toContain("session s-1: could not say why codex stopped: post refused: 403");
  });

  it("the room line is scrubbed and capped: no terminal escapes, no token", async () => {
    const posts: string[] = [];
    const { w } = wakerFor([{ code: 1, err: `\x1b[31mError: ghp_${"a".repeat(36)} refused\x1b[0m` }], async (_n, _s, line) => void posts.push(line));
    await w.tick();
    await w.waitForWorkers();
    expect(posts[0]).not.toContain("\x1b");
    expect(posts[0]).not.toContain(`ghp_${"a".repeat(36)}`);
    expect(stoppedLine("Codex", null, "x", true)).toBe("Codex did not start: x");
  });

  it("a session whose run launched hears \"stopped\", not \"did not start\"; a state it cannot read says stopped, and is logged", async () => {
    const posts: Array<[string, string]> = [];
    const { w } = wakerFor([{ code: 1, err: "boom" }], async (_n, s, l) => void posts.push([s, l]), () => new Set(["s-2"]));
    await w.tick();
    await w.waitForWorkers();
    expect(posts).toEqual([
      ["s-1", "Codex did not start on Antoine's Mac: boom"],
      ["s-2", "Codex stopped on Antoine's Mac: boom"],
    ]);
    const unreadable: Array<[string, string]> = [];
    const r = wakerFor([{ code: 1, err: "boom" }], async (_n, s, l) => void unreadable.push([s, l]), () => {
      throw new Error("bad json");
    });
    await r.w.tick();
    await r.w.waitForWorkers();
    expect(unreadable.map(([, l]) => l)).toEqual(["Codex stopped on Antoine's Mac: boom", "Codex stopped on Antoine's Mac: boom"]);
    expect(r.lines.some((l) => l.includes("worker state could not be read (bad json)"))).toBe(true);
  });

  it("the worker's environment carries who it was woken for, and never one inherited from the waker", () => {
    const env = workerEnvFromWaker({ SYNAP_WOKEN_FOR: "stale" }, false, null, { name: "Codex", sessions: ["s-1"] });
    expect(JSON.parse(env.SYNAP_WOKEN_FOR!)).toEqual({ name: "Codex", sessions: ["s-1"] });
    expect(workerEnvFromWaker({ SYNAP_WOKEN_FOR: "stale" }, false, null).SYNAP_WOKEN_FOR).toBeUndefined();
  });

  it("postAsAgent posts with the agent's key on its OWN pod only, and the key never reaches the room", async () => {
    const calls: Array<{ pod: string; key: string; tool: string; args: Record<string, unknown> }> = [];
    const mcpFor = (pod: string, key: string) => ({
      call: async (tool: string, args: Record<string, unknown> = {}) => {
        calls.push({ pod, key, tool, args });
        return { isError: false, text: tool === "synap_get_session" ? JSON.stringify({ session: { channelId: "room-1" } }) : "{}" };
      },
    });
    const KEY = "agentkey-secret-0123456789";
    const profile = (name: string) => (name === "codex" ? { apiKey: KEY, podName: "team" } : null);
    const input = { name: "codex", wakerPodUrl: "https://Pod.Example/", sessionId: "s-1", line: `Codex did not start: bad key ${KEY}`, idempotencyKey: "k-1" };
    await postAsAgent(input, { profile, podUrlOf: () => "https://pod.example", mcpFor });
    const post = calls.find((c) => c.tool === "synap_post_message")!;
    expect(post).toMatchObject({ pod: "https://pod.example", key: KEY, args: { channelId: "room-1", idempotencyKey: "k-1" } });
    expect(String(post.args.content)).not.toContain(KEY);
  });

  it("postAsAgent never sends a session of this pod to an agent saved for another pod, nor without a key", async () => {
    const calls: string[] = [];
    const mcpFor = () => ({
      call: async (tool: string) => {
        calls.push(tool);
        return { isError: false, text: JSON.stringify({ channelId: "room-1" }) };
      },
    });
    const profile = (name: string) => (name === "codex" ? { apiKey: "agentkey-secret-0123456789", podName: "team" } : null);
    const input = { name: "codex", wakerPodUrl: "https://Pod.Example/", sessionId: "s-1", line: "Codex did not start: x", idempotencyKey: "k-1" };
    await expect(postAsAgent(input, { profile, podUrlOf: () => "https://other.example", mcpFor })).rejects.toThrow(/saved for https:\/\/other\.example, not https:\/\/Pod\.Example\/: nothing was posted/);
    await expect(postAsAgent({ ...input, name: "ghost" }, { profile, podUrlOf: () => "https://pod.example", mcpFor })).rejects.toThrow(/no key is saved for ghost/);
    expect(calls).toEqual([]);
  });

  it("a crash Node printed: the reason is its Error line, not the stack frames or the Node.js trailer", () => {
    const k = stderrReasonKeeper();
    k.push("file:///x/index.js:3\n    throw new TypeError(\"bad wake\");\n    ^\n\nTypeError: bad wake\n    at file:///x/index.js:3:11\n\nNode.js v22.18.0\n");
    expect(k.last()).toBe("TypeError: bad wake");
  });

  it("the reason is the last error line, not the hint or help lines after it; else the last line; across chunks", () => {
    const k = stderrReasonKeeper();
    expect(k.last()).toBeNull();
    k.push("first line\nsecond ");
    k.push("half\n\n");
    expect(k.last()).toBe("second half");
    k.push("  ✗ codex's wake ");
    k.push("refused\n    Need help? Open a ticket: https://x\n");
    expect(k.last()).toBe("codex's wake refused");
    k.push("\u001b[31m  ✗ later error\u001b[0m");
    expect(k.last()).toBe("later error");
  });

  it("the reason is the LAST reason line in order of appearance: an error-mark line or an Error line, whichever came later", () => {
    const a = stderrReasonKeeper();
    a.push("TypeError: early\n  ✗ later refusal\n    Need help? https://x\n");
    expect(a.last()).toBe("later refusal");
    const b = stderrReasonKeeper();
    b.push("  ✗ early refusal\nRangeError: later crash\n    at x (y.js:1:1)\n\nNode.js v22.18.0\n");
    expect(b.last()).toBe("RangeError: later crash");
  });

  it("synap waker's own start passes who the worker was woken for into its environment (the glue, end to end)", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-glue-"));
    const script = path.join(home, "fake-synap.mjs");
    fs.writeFileSync(script, `process.stdout.write(JSON.stringify({ woken: process.env.SYNAP_WOKEN_FOR, trusted: process.env.SYNAP_TRUSTED_FOLDERS }));\n`);
    const start = wakerWorkerStart([], false, (name, extra, ctx) => spawnWorker(name, extra, { ...ctx, nodePath: process.execPath, synapPath: script, home }));
    const w = start("codex", { trustedFolders: ["/srv/code"], wokenFor: { name: "Codex", sessions: ["s-1", "s-2"] } });
    expect(await w.done).toBe(0);
    const seen = JSON.parse(fs.readFileSync(path.join(home, ".synap", "waker", "codex.log"), "utf8"));
    expect(JSON.parse(seen.woken)).toEqual({ name: "Codex", sessions: ["s-1", "s-2"] });
    expect(JSON.parse(seen.trusted)).toEqual(["/srv/code"]);
  });

  it("spawnWorker: a real uncaught throw in the worker gives its Error line as the reason", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-spawn-throw-"));
    const script = path.join(home, "fake-synap.mjs");
    fs.writeFileSync(script, `throw new RangeError("the wake is not one");\n`);
    const w = spawnWorker("codex", [], { nodePath: process.execPath, synapPath: script, home });
    expect(await w.done).toBe(1);
    expect(w.lastError()).toBe("RangeError: the wake is not one");
  });

  it("spawnWorker: a real worker's stderr reaches its log AND its last line is kept", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-spawn-err-"));
    const script = path.join(home, "fake-synap.mjs");
    // The shape a synap prints when a command throws: the error line, then the help footer.
    const stderr = `first\n  ✗ ${PIN_LINE}\n    Need help? Open a ticket: https://synap.live/support\n`;
    fs.writeFileSync(script, `process.stdout.write("out\\n"); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 1;\n`);
    const w = spawnWorker("codex", [], { nodePath: process.execPath, synapPath: script, home });
    expect(await w.done).toBe(1);
    expect(w.lastError()).toBe(PIN_LINE);
    const log = fs.readFileSync(path.join(home, ".synap", "waker", "codex.log"), "utf8");
    expect(log).toContain("out\n");
    expect(log).toContain(PIN_LINE);
  });
});

describe("synap waker restart (restartWakerCommandCore)", () => {
  const install = (mac: ReturnType<typeof fakeMac>) => {
    fs.mkdirSync(path.dirname(plistPathFor(mac.home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(plistPathFor(mac.home, WAKER_LABEL), "<plist/>");
  };

  it("not installed: says so, restarts nothing, exits 1", async () => {
    const mac = fakeMac();
    const said: string[] = [];
    expect(await restartWakerCommandCore({}, { service: mac.service, busy: () => null, say: (l) => said.push(l) })).toBe(1);
    expect(said.join(" ")).toContain("No waker service is installed");
    expect(mac.calls).toEqual([]);
  });

  it("idle: kickstart -k at once", async () => {
    const mac = fakeMac([WAKER_LABEL]);
    install(mac);
    const said: string[] = [];
    expect(await restartWakerCommandCore({}, { service: mac.service, busy: () => null, say: (l) => said.push(l) })).toBe(0);
    expect(mac.calls).toContain(`kickstart -k gui/501/${WAKER_LABEL}`);
  });

  it("work running: waits (said), then restarts once it ended", async () => {
    const mac = fakeMac([WAKER_LABEL]);
    install(mac);
    const said: string[] = [];
    let looks = 0;
    const sleep = vi.fn(async () => {});
    const code = await restartWakerCommandCore(
      {},
      { service: mac.service, busy: () => (++looks <= 2 ? "work is running (a)" : null), sleep, say: (l) => said.push(l) }
    );
    expect(code).toBe(0);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(said[0]).toContain("waiting for the work to end");
  });

  it("work that never ends: gives up after the bound, restarts nothing", async () => {
    const mac = fakeMac([WAKER_LABEL]);
    install(mac);
    const said: string[] = [];
    const code = await restartWakerCommandCore({}, { service: mac.service, busy: () => "work is running (a)", sleep: async () => {}, say: (l) => said.push(l) });
    expect(code).toBe(1);
    expect(said.join(" ")).toContain("--now");
    expect(mac.calls.some((c) => c.startsWith("kickstart"))).toBe(false);
  });

  it("--now restarts without looking at the work", async () => {
    const mac = fakeMac([WAKER_LABEL]);
    install(mac);
    const busy = vi.fn(() => "work is running (a)");
    expect(await restartWakerCommandCore({ now: true }, { service: mac.service, busy, say: () => {} })).toBe(0);
    expect(busy).not.toHaveBeenCalled();
    expect(mac.calls).toContain(`kickstart -k gui/501/${WAKER_LABEL}`);
  });

  it("Linux: systemctl --user restart", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "waker-linux-"));
    const calls: string[] = [];
    const run = async (cmd: string, args: string[]) => (calls.push(`${cmd} ${args.join(" ")}`), { code: 0, stdout: "", stderr: "" });
    const service: ServiceDeps = { home, uid: 1000, platform: "linux", launchctl: async () => ({ code: 1, stdout: "", stderr: "" }) };
    fs.mkdirSync(path.dirname(wakerUnitPath(home)), { recursive: true });
    fs.writeFileSync(wakerUnitPath(home), "[Unit]\n");
    expect(await restartWakerCommandCore({}, { service, run, busy: () => null, say: () => {} })).toBe(0);
    expect(calls).toEqual([`systemctl --user restart ${WAKER_UNIT}`]);
  });
});

describe("a waker whose synap was updated under it says so (staleWakerLine, createWaker)", () => {
  it("only a NEWER installed version is stale; prerelease order holds; unknown is never stale", () => {
    expect(staleWakerLine("1.13.1", "1.13.2")).toBe("this waker runs 1.13.1; 1.13.2 is installed: run `synap waker restart`");
    expect(staleWakerLine("1.13.2", "1.13.2")).toBeNull();
    expect(staleWakerLine("1.13.2", "1.13.1")).toBeNull();
    expect(staleWakerLine("1.13.2-next.4", "1.13.2")).not.toBeNull();
    expect(staleWakerLine("1.13.2", "1.13.2-next.4")).toBeNull();
    expect(staleWakerLine("1.13.1", null)).toBeNull();
    expect(staleWakerLine("unknown", "1.13.2")).toBeNull();
  });

  it("a tick logs it once, looks again only after the interval, and says a newer one again", async () => {
    let t = 1_000_000;
    let installed = "1.0.0";
    const lines: string[] = [];
    const reads = vi.fn(() => installed);
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: pod([list({ wakesAgents: false })]).fetchImpl,
      saved: () => new Map(),
      startWorker: () => {
        throw new Error("must not start");
      },
      now: () => t,
      say: (l) => lines.push(l),
      runningVersion: "1.0.0",
      installedVersion: reads,
    });
    await w.tick();
    expect(lines.filter((l) => l.includes("synap waker restart"))).toEqual([]);
    installed = "1.1.0";
    await w.tick();
    // Inside the interval: not read again, nothing said.
    expect(reads).toHaveBeenCalledTimes(1);
    t += WAKER_STALE_CHECK_MS;
    await w.tick();
    await w.tick();
    expect(lines.filter((l) => l.includes("this waker runs 1.0.0; 1.1.0 is installed"))).toHaveLength(1);
    installed = "1.2.0";
    t += WAKER_STALE_CHECK_MS;
    await w.tick();
    expect(lines.filter((l) => l.includes("1.2.0 is installed"))).toHaveLength(1);
  });

  it("an unreadable installed version never fails a tick", async () => {
    const w = createWaker({
      podUrl: "https://p",
      computerKey: "k",
      fetchImpl: pod([list({ wakesAgents: false })]).fetchImpl,
      saved: () => new Map(),
      startWorker: () => {
        throw new Error("must not start");
      },
      say: () => {},
      runningVersion: "1.0.0",
      installedVersion: () => {
        throw new Error("EACCES");
      },
    });
    await expect(w.tick()).resolves.toMatchObject({ wakesAgents: false });
  });
});
