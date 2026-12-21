/**
 * A handed session whose run on this computer ended long ago (dogfood 13 Dec
 * 2026: November runs still handed, a `--once` worker woken every few minutes
 * that starts nothing and says nothing). The worker says it ONCE in the room
 * and stamps it; the waker reads the stamp and stops re-waking the agent for
 * it until the session changes. A stubbed pod, a real state file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import type { RunClaim } from "./worker-claim.js";
import type { WorkerEngine } from "./worker-engine.js";
import {
  createWorker,
  endedHere,
  endedRoomLine,
  freshRunSignal,
  MAX_LAUNCH_RETRIES,
  MAX_RESUMES,
  reHanded,
  signaled,
} from "./worker.js";
import { endedSessionIds, loadState, saveState, wakeMark, type RunRecord } from "./worker-state.js";
import { ENDED_REWAKE_MS, ENDED_SAY_AFTER_MS, REWAKE_MS } from "./worker-timeouts.js";
import { planWakes, type WakeList } from "./waker.js";

const S = "eeeeeeee-0000-4000-8000-000000000001";
const AGENT = "ended-test";
const DAY = 24 * 60 * 60_000;

let home: string;
let oldHome: string | undefined;
const workers: Array<{ stop(): void }> = [];

beforeEach(() => {
  oldHome = process.env.HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "we-home-")));
  process.env.HOME = home;
});

afterEach(() => {
  for (const w of workers.splice(0)) w.stop();
  // An unset HOME stays unset (assigning undefined would set the string "undefined").
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
});

const ended = (over: Partial<RunRecord> = {}): RunRecord => ({
  sessionId: S,
  status: "done",
  startedAt: new Date(Date.now() - 3 * DAY).toISOString(),
  finishedAt: new Date(Date.now() - 2 * DAY).toISOString(),
  claudeSessionId: "cc-1",
  process: "mac:1:2",
  ...over,
});

/** A pod that hands S and whose room holds `room`; every call recorded. */
function pod(room: Array<Record<string, unknown>> = [], item: Record<string, unknown> = { id: S, goal: "g" }) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const mcp: McpCallClient = {
    async call(tool, args = {}) {
      calls.push({ tool, args });
      if (tool === "synap_orient") {
        return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: 1, items: [item] } } }), headers: new Headers() };
      }
      if (tool === "synap_get_session") {
        return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } }) };
      }
      if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: room }) };
      return { isError: false, text: "{}" };
    },
  };
  return { mcp, calls, posts: () => calls.filter((c) => c.tool === "synap_post_message") };
}

/** A worker on the stubbed pod. `dryRun`: a launch is recorded, nothing is started (no process, no claim). */
const mk = (
  p: ReturnType<typeof pod>,
  o: { live?: { claudeBin: string }; claim?: () => Promise<RunClaim>; accounts?: string; fetchImpl?: typeof fetch } = {}
) => {
  const w = createWorker(
    {
      agent: AGENT,
      cwd: home,
      claudeBin: o.live?.claudeBin ?? "/nonexistent/claude",
      protocols: "code,work-folder",
      workRoot: path.join(home, "work"),
      dryRun: !o.live,
      ...(o.accounts ? { accounts: o.accounts } : {}),
    },
    {
      mcp: p.mcp,
      podUrl: "https://pod.example",
      apiKey: "k",
      selfAgentId: "self",
      claim: o.claim ?? (async () => ({ kind: "claimed", epoch: 1 })),
      // Code runs need agent GitHub access (never the person's login): a fake App.
      githubPass: () => ({ get: async () => "ghs_test" }),
      say: () => {},
      computerName: "Studio Mac",
      ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
    }
  );
  workers.push(w);
  return w;
};

describe("a handed session whose run here ended long ago", () => {
  it("is said ONCE in its room (keyed per session and run process), stamped, and the next process says nothing again", async () => {
    saveState(AGENT, { runs: { [S]: ended() } });
    const p = pod();
    const first = mk(p);
    await first.tick();
    first.stop();
    expect(p.posts()).toHaveLength(1);
    expect(p.posts()[0]!.args).toMatchObject({ channelId: "room-1", idempotencyKey: `worker-ended:${AGENT}:${S}:mac:1:2` });
    expect(String(p.posts()[0]!.args.content)).toContain("close the session");
    // Named by the pod's name of this computer, never its hostname.
    expect(String(p.posts()[0]!.args.content)).toMatch(/^The run of this session on Studio Mac finished on /);
    // Another --once worker, woken again: no second line.
    const p2 = pod();
    await mk(p2).tick();
    expect(p2.posts()).toHaveLength(0);
    // The waker reads the stamp: it skips S.
    expect([...endedSessionIds(AGENT).keys()]).toEqual([S]);
  });

  it("a DONE run the pod heard end, quiet since: stamped at once and silently (no room line yet), so the waker stops waking it; a failed one is not", async () => {
    const mark = { id: S, goal: "g", handedAt: "2026-12-01T00:00:00.000Z" };
    saveState(AGENT, {
      runs: {
        [S]: ended({
          finishedAt: new Date(Date.now() - 60_000).toISOString(),
          settledAt: new Date(Date.now() - 50_000).toISOString(),
          claimedAt: "2026-11-30T00:00:00.000Z",
        }),
      },
    });
    const p = pod([], mark);
    await mk(p).tick();
    expect(p.posts()).toHaveLength(0);
    expect(endedSessionIds(AGENT, Date.now(), false).get(S)).toBe(wakeMark(mark));
    expect(loadState(AGENT).runs[S]!.endedSaid?.silent).toBe(true);

    saveState(AGENT, {
      runs: { [S]: ended({ status: "failed", finishedAt: new Date(Date.now() - 60_000).toISOString(), settledAt: new Date(Date.now() - 50_000).toISOString() }) },
    });
    await mk(pod([], mark)).tick();
    expect(loadState(AGENT).runs[S]!.endedSaid).toBeUndefined();
  });

  it("a run with no conversation to resume: its room is not read, and its line never says nothing came in", async () => {
    saveState(AGENT, { runs: { [S]: ended({ claudeSessionId: undefined }) } });
    const p = pod();
    await mk(p).tick();
    expect(p.calls.filter((c) => c.tool === "synap_get_thread_context")).toHaveLength(0);
    expect(p.posts()).toHaveLength(1);
    const line = String(p.posts()[0]!.args.content);
    expect(line).toContain("cannot be resumed there (it left no conversation to resume)");
    expect(line).not.toContain("nothing has come in");
    expect(line).not.toContain("post the next step");
  });

  it("resumed the most times allowed: the same \"cannot be resumed\" line, not \"nothing came in\"", () => {
    const line = endedRoomLine(ended(), "Studio Mac", "resumed-max");
    expect(line).toContain(`it was already resumed ${MAX_RESUMES} times`);
    expect(line).not.toContain("nothing has come in");
  });

  it("a room post since it ended resumes it as before; nothing is said", async () => {
    saveState(AGENT, { runs: { [S]: ended() } });
    const p = pod([{ id: "m1", content: "please also do X", timestamp: new Date().toISOString(), role: "user" }]);
    const w = mk(p);
    expect((await w.tick()).launched).toBe(1); // resumed with the follow-up (a dry run: recorded, nothing started)
    expect(p.posts().filter((c) => String(c.args.content).includes("close the session"))).toHaveLength(0);
    expect(w.state.runs[S]!.endedSaid).toBeUndefined();
    expect(endedSessionIds(AGENT).size).toBe(0);
  });

  it("not yet a day, or a failed launch with retries left: not ended", () => {
    const now = Date.now();
    expect(endedHere(ended(), now)).toBe(true);
    expect(endedHere(ended({ finishedAt: new Date(now - ENDED_SAY_AFTER_MS + 60_000).toISOString() }), now)).toBe(false);
    expect(endedHere(ended({ status: "failed", claudeSessionId: undefined, launchRetries: 1 }), now)).toBe(false);
    expect(endedHere(ended({ status: "failed", claudeSessionId: undefined, launchRetries: MAX_LAUNCH_RETRIES }), now)).toBe(true);
    expect(endedHere(ended({ status: "superseded" }), now)).toBe(false);
    // Handed to the agent again after the run ended (a re-hand, the pod's handedAt): new, not ended.
    expect(endedHere(ended(), now, { handedAt: new Date(now - DAY).toISOString() })).toBe(false);
    expect(endedHere(ended(), now, { handedAt: new Date(now - 3 * DAY).toISOString() })).toBe(true);
    // Its end recorded on the pod just now (a limited run failed this tick): not long ago.
    expect(endedHere(ended({ status: "failed", settledAt: new Date(now).toISOString() }), now)).toBe(false);
    expect(endedRoomLine(ended({ finishedAt: "2026-11-20T10:00:00.000Z" }), "mac")).toMatch(/^The run of this session on mac finished on 2026-11-20/);
  });

  it("the stamp lapses after ENDED_REWAKE_MS: the room is read again (a post since is answered within a day)", () => {
    const checkedAt = new Date(Date.now() - ENDED_REWAKE_MS - 1).toISOString();
    saveState(AGENT, { runs: { [S]: ended({ endedSaid: { saidAt: checkedAt, checkedAt } }) } });
    expect(endedSessionIds(AGENT).size).toBe(0);
  });

  it("on a pod with the long-poll the stamp never lapses: only the pod's mark moving wakes the agent again", () => {
    const checkedAt = new Date(Date.now() - 30 * ENDED_REWAKE_MS).toISOString();
    saveState(AGENT, { runs: { [S]: ended({ endedSaid: { saidAt: checkedAt, checkedAt, mark: wakeMark({}) } }) } });
    expect(endedSessionIds(AGENT, Date.now(), false)).toEqual(new Map([[S, wakeMark({})]]));
    expect(endedSessionIds(AGENT).size).toBe(0);
  });
});

describe("a session handed to the agent again after its run here ended (a re-hand)", () => {
  /** A `claude` that names a NEW conversation, writes its arguments down and exits at once. */
  const fakeClaude = () => {
    const bin = path.join(home, "fake-claude.sh");
    fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${home}/claude-args.log"\necho '{"type":"system","subtype":"init","session_id":"cc-2"}'\nexit 0\n`, { mode: 0o755 });
    return bin;
  };
  const reHand = { id: S, goal: "g", handedAt: new Date(Date.now() - DAY).toISOString() };

  it("starts a FRESH run through the claim (never --resume of the ended conversation), with an empty room", async () => {
    saveState(AGENT, { runs: { [S]: ended() } });
    const claims: string[] = [];
    const w = mk(pod([], reHand), {
      live: { claudeBin: fakeClaude() },
      claim: async (): Promise<RunClaim> => {
        claims.push(S);
        return { kind: "claimed", epoch: 2 };
      },
    });
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();
    expect(claims).toEqual([S]);
    const args = fs.readFileSync(path.join(home, "claude-args.log"), "utf8");
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("cc-1");
    expect(w.state.runs[S]!.claudeSessionId).toBe("cc-2");
  });

  it("no Claude account has room (transient): said ONCE, stamped for the waker, never used up; it never asks to hand it again", async () => {
    saveState(AGENT, { runs: { [S]: ended() } });
    const accounts = path.join(home, "accounts.json");
    fs.writeFileSync(accounts, JSON.stringify({ version: 1, reserve: 0, accounts: [{ id: "a1", label: "one", token: "sk-ant-oat01-x" }] }), { mode: 0o600 });
    // Every account the probe asks about is refused: none has room.
    const fetchImpl = (async () => new Response(JSON.stringify({ error: { message: "invalid token" } }), { status: 401 })) as unknown as typeof fetch;
    let claims = 0;
    const p = pod([], reHand);
    const w = mk(p, {
      live: { claudeBin: fakeClaude() },
      accounts,
      fetchImpl,
      claim: async (): Promise<RunClaim> => {
        claims++;
        return { kind: "claimed", epoch: 1 };
      },
    });
    expect((await w.tick()).launched).toBe(0);
    await w.tick();
    expect(claims).toBe(0);
    expect(p.posts()).toHaveLength(1);
    const line = String(p.posts()[0]!.args.content);
    expect(line).toContain("A fresh run starts on Studio Mac as soon as one of its Claude accounts has room");
    expect(line).not.toMatch(/hand it again/i);
    expect(p.posts()[0]!.args.idempotencyKey).toBe(`worker-rehand:${AGENT}:${S}:${reHand.handedAt}`);
    expect(w.state.runs[S]!.signalSince).toBeUndefined();
    expect([...endedSessionIds(AGENT).keys()]).toEqual([S]);
    // Transient: it lapses even on a pod with the long-poll, where a stamp for good never does.
    expect(w.state.runs[S]!.endedSaid?.transient).toBe(true);
    expect(endedSessionIds(AGENT, Date.now() + ENDED_REWAKE_MS + 1, false).size).toBe(0);
  });

  it("a hand-off older than the pod's grant of the run's claim is not a re-hand (a local clock behind the pod)", () => {
    const now = Date.now();
    const rec = ended({ claimedAt: new Date(now - DAY / 2).toISOString() });
    expect(reHanded(rec, { handedAt: new Date(now - DAY).toISOString() })).toBe(false);
    expect(reHanded(ended(), { handedAt: new Date(now - DAY).toISOString() })).toBe(true);
  });

  it("another run holds the claim: one line (the held line), the re-hand used up and stamped; the next process says nothing again", async () => {
    saveState(AGENT, { runs: { [S]: ended() } });
    const held = async (): Promise<RunClaim> => ({ kind: "held", heldBy: { process: "devbox:9:1", computer: "devbox" } });
    let claims = 0;
    const counting = async () => (claims++, held());
    const p = pod([], reHand);
    const w = mk(p, { live: { claudeBin: fakeClaude() }, claim: counting });
    expect((await w.tick()).launched).toBe(0);
    w.stop();
    expect(p.posts()).toHaveLength(1);
    expect(w.state.runs[S]!.signalSince).toBe(reHand.handedAt);
    expect([...endedSessionIds(AGENT).keys()]).toEqual([S]);
    // The next --once worker: the re-hand is used up, no claim, no line.
    const p2 = pod([], reHand);
    await mk(p2, { live: { claudeBin: fakeClaude() }, claim: counting }).tick();
    expect(claims).toBe(1);
    expect(p2.posts()).toHaveLength(0);
  });
});

describe("the waker skips a session said to have ended, until it changes", () => {
  const list = (resume?: true): WakeList => ({
    computer: { id: "m", name: "Mac" },
    wakesAgents: true,
    leaseMs: 120_000,
    unreadable: [],
    agents: [{ agentUserId: "a-1", name: "claude-code", sessions: [{ id: S, ...(resume ? { resume } : {}) }] }],
  });
  const base = { saved: new Map([["a-1", AGENT]]), running: new Set<string>(), now: 10 * DAY };

  it("not woken for it, not even after REWAKE_MS; handed back to resume since, or new work: woken", () => {
    const ended = new Map([["a-1", new Map([[S, wakeMark({})]])]]);
    const woken = new Map([["a-1", { sessions: [S], at: base.now - REWAKE_MS }]]);
    expect(planWakes(list(), { ...base, woken }).start).toHaveLength(1); // without the stamp: re-woken
    expect(planWakes(list(), { ...base, woken, ended }).start).toEqual([]);
    expect(planWakes(list(), { ...base, woken: new Map(), ended }).start).toEqual([]); // a restarted waker too
    expect(planWakes(list(true), { ...base, woken: new Map(), ended }).start).toHaveLength(1);
    const more = list();
    more.agents[0]!.sessions.push({ id: "s-new" });
    expect(planWakes(more, { ...base, woken, ended }).start.map((s) => s.reason)).toEqual(["handed s-new"]);
  });
});

describe("new input for the agent after its run here ended (finding f426e7ef)", () => {
  /** A program engine (Hermes): it writes its arguments down and exits at once, leaving no conversation. */
  const fakeProgram = () => {
    const bin = path.join(home, "fake-hermes.sh");
    fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${home}/program-args.log"\nexit 0\n`, { mode: 0o755 });
    return bin;
  };
  const programEngine = (bin: string) =>
    ({
      kind: "program",
      template: "hermes",
      program: "hermes",
      programPath: bin,
      wake: { program: "hermes", args: ["chat", "-q", "{prompt}"], params: {}, envStrip: [] },
    }) as unknown as WorkerEngine;
  /** Hermes on session 315206f2: its run ended blocked on a question, no conversation left. */
  const blocked = (over: Partial<RunRecord> = {}) =>
    ended({ status: "done", claudeSessionId: undefined, result: "blocked", ...over });

  it("signaled: input newer than the run's end, settle, claim and the last signal used; never a resume item", () => {
    const now = Date.now();
    const rec = blocked();
    expect(signaled(rec, { signalAt: new Date(now - DAY).toISOString() })).toBe(true);
    expect(signaled(rec, { signalAt: new Date(now - 3 * DAY).toISOString() })).toBe(false);
    expect(signaled(rec, {})).toBe(false);
    expect(signaled(rec, { signalAt: new Date(now - DAY).toISOString(), resume: true })).toBe(false);
    expect(signaled(blocked({ signalSince: new Date(now - DAY / 2).toISOString() }), { signalAt: new Date(now - DAY).toISOString() })).toBe(false);
    expect(signaled(blocked({ status: "running" }), { signalAt: new Date(now).toISOString() })).toBe(false);
  });

  it("a fresh run for a run with no conversation; a Claude run is resumed instead (step 3), never started fresh by input", () => {
    const at = new Date(Date.now() - DAY).toISOString();
    expect(freshRunSignal(blocked(), { signalAt: at })).toEqual({ at, why: "input" });
    expect(freshRunSignal(ended(), { signalAt: at })).toBeUndefined();
    // A re-hand and input: the newer one is used up.
    const later = new Date(Date.now() - DAY / 2).toISOString();
    expect(freshRunSignal(blocked(), { signalAt: at, handedAt: later })).toEqual({ at: later, why: "handed" });
    expect(freshRunSignal(blocked(), { signalAt: later, handedAt: at })).toEqual({ at: later, why: "input" });
  });

  it("the person answered: a program engine's ended run starts FRESH through the claim, told what came in", async () => {
    saveState(AGENT, { runs: { [S]: blocked() } });
    const signalAt = new Date(Date.now() - DAY).toISOString();
    const claims: string[] = [];
    const p = pod([], { id: S, goal: "g", handedAt: new Date(Date.now() - 4 * DAY).toISOString(), signalAt });
    const w = createWorker(
      {
        agent: AGENT,
        cwd: home,
        protocols: "code,work-folder",
        workRoot: path.join(home, "work"),
        engine: programEngine(fakeProgram()),
      },
      {
        mcp: p.mcp,
        podUrl: "https://pod.example",
        apiKey: "k",
        selfAgentId: "self",
        claim: async (): Promise<RunClaim> => {
          claims.push(S);
          return { kind: "claimed", epoch: 2 };
        },
        githubPass: () => ({ get: async () => "ghs_test" }),
        say: () => {},
        computerName: "hermes",
      }
    );
    workers.push(w);
    expect((await w.tick()).launched).toBe(1);
    await w.waitForChildren();
    expect(claims).toEqual([S]);
    const args = fs.readFileSync(path.join(home, "program-args.log"), "utf8");
    expect(args).toContain(`new input reached it at ${signalAt}`);
    // Never the "it cannot be resumed" line: it was restarted.
    expect(p.posts().filter((c) => String(c.args.content).includes("cannot be resumed"))).toHaveLength(0);
    // The next look: that input is older than the new run's end, so nothing starts again.
    expect(signaled(w.state.runs[S], { signalAt })).toBe(false);
  });

  it("another run holds the claim: the input is used up and stamped for the waker with the pod's mark", async () => {
    saveState(AGENT, { runs: { [S]: blocked() } });
    const signalAt = new Date(Date.now() - DAY).toISOString();
    const item = { id: S, goal: "g", signalAt };
    const p = pod([], item);
    const w = createWorker(
      { agent: AGENT, cwd: home, protocols: "code,work-folder", workRoot: path.join(home, "work"), engine: programEngine(fakeProgram()) },
      {
        mcp: p.mcp,
        podUrl: "https://pod.example",
        apiKey: "k",
        selfAgentId: "self",
        claim: async (): Promise<RunClaim> => ({ kind: "held", heldBy: { process: "devbox:9:1", computer: "devbox" } }),
        githubPass: () => ({ get: async () => "ghs_test" }),
        say: () => {},
      }
    );
    workers.push(w);
    expect((await w.tick()).launched).toBe(0);
    expect(w.state.runs[S]!.signalSince).toBe(signalAt);
    expect(loadState(AGENT).runs[S]!.endedSaid?.mark).toBe(wakeMark(item));
  });

  it("a Claude run whose session got input that is no room message (a decided proposal) resumes its conversation", async () => {
    saveState(AGENT, { runs: { [S]: ended() } });
    const signalAt = new Date(Date.now() - DAY).toISOString();
    const p = pod([], { id: S, goal: "g", signalAt });
    const w = mk(p);
    expect((await w.tick()).launched).toBe(1); // a dry run: the resume is recorded, nothing started
    expect(w.state.runs[S]!.resumes).toBe(1);
    expect(w.state.runs[S]!.claudeSessionId).toBe("cc-1");
    expect(p.posts().filter((c) => String(c.args.content).includes("close the session"))).toHaveLength(0);
  });
});

describe("the waker wakes an agent again when the pod's mark of a session moves", () => {
  const list = (s: Record<string, unknown>): WakeList => ({
    computer: { id: "m", name: "hermes" },
    wakesAgents: true,
    leaseMs: 120_000,
    unreadable: [],
    agents: [{ agentUserId: "a-1", name: "hermes", sessions: [{ id: S, ...s }] }],
  });
  const base = { saved: new Map([["a-1", AGENT]]), running: new Set<string>(), now: 10 * DAY };
  const HANDED = "2026-12-16T11:09:51.930Z";
  const ANSWER = "2026-12-17T16:58:00.000Z";

  it("said ended with no input: skipped; the person answers: woken at once, even by a restarted waker", () => {
    const before = { handedAt: HANDED, signalAt: null };
    const ended = new Map([["a-1", new Map([[S, wakeMark(before)]])]]);
    expect(planWakes(list(before), { ...base, woken: new Map(), ended }).start).toEqual([]);
    expect(planWakes(list({ handedAt: HANDED, signalAt: ANSWER }), { ...base, woken: new Map(), ended }).start).toHaveLength(1);
    // A re-hand since (caf1e9cf) is seen too.
    expect(planWakes(list({ handedAt: ANSWER, signalAt: null }), { ...base, woken: new Map(), ended }).start).toHaveLength(1);
  });

  it("woken for it within REWAKE_MS: an answer since wakes it again at once, named; the same mark waits", () => {
    const marks = { [S]: wakeMark({ handedAt: HANDED, signalAt: null }) };
    const woken = new Map([["a-1", { sessions: [S], at: base.now - 60_000, marks }]]);
    expect(planWakes(list({ handedAt: HANDED, signalAt: null }), { ...base, woken }).start).toEqual([]);
    const plan = planWakes(list({ handedAt: HANDED, signalAt: ANSWER }), { ...base, woken });
    expect(plan.start.map((s) => s.reason)).toEqual([`new input on ${S.slice(0, 8)}`]);
    // Its worker still runs: never a second one; it is woken once that one exits.
    expect(planWakes(list({ handedAt: HANDED, signalAt: ANSWER }), { ...base, woken, running: new Set(["a-1"]) }).start).toEqual([]);
  });
});
