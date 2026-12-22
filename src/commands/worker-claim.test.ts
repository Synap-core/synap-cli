/**
 * A run's claim on its session and its replacement (plan d8d386c6 §1): the
 * claim door's answers, a launch that another live run holds, and a run the
 * poll says was replaced (`X-Synap-Fenced`): stopped, its GitHub pass revoked,
 * ended `superseded`, never resumed. With a fake `claude` and a stubbed pod.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpReplyCappedError, type McpCallClient } from "../lib/mcp-call.js";
import { claimRun, heldRoomLine, SUPERSEDED_ROOM_LINE, type RunClaim } from "./worker-claim.js";
import { createWorker, type ExecFn, type WorkerDeps, type WorkerOptions } from "./worker.js";
import { stateDir } from "./worker-state.js";

const S = "aaaaaaaa-0000-4000-8000-000000000001";
const AGENT = "claim-test";

describe("claimRun: the pod's claim door", () => {
  const answer = (status: number, body: unknown) => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  };
  const claim = (fetchImpl: typeof fetch) =>
    claimRun({ podUrl: "https://pod.example/", apiKey: "agent-key", sessionId: S, process: "box:1:2", mode: "once", fetchImpl });

  it("200 claims, with the launch's process in the body, on the agent's key and the worker's stamp", async () => {
    const { seen, fetchImpl } = answer(200, { epoch: 3, claimedAt: "2026-12-11T10:00:00.000Z" });
    expect(await claim(fetchImpl)).toEqual({ kind: "claimed", epoch: 3, claimedAt: "2026-12-11T10:00:00.000Z" });
    // An older pod's 200 carries no claimedAt (nor one that is not a time).
    expect(await claim(answer(200, { epoch: 3, claimedAt: "soon" }).fetchImpl)).toEqual({ kind: "claimed", epoch: 3 });
    expect(seen[0].url).toBe(`https://pod.example/api/hub/focus-sessions/${S}/run-claim`);
    expect(seen[0].init.method).toBe("POST");
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ process: "box:1:2" });
    const h = seen[0].init.headers as Record<string, string>;
    expect(h.Authorization).toBe("Bearer agent-key");
    expect(h["X-Synap-Runner"]).toMatch(/^synap-worker\//);
    expect(h["X-Synap-Runner-Mode"]).toBe("once");
  });

  it("404 is a pod older than the claim: launch as before", async () => {
    expect(await claim(answer(404, "not found").fetchImpl)).toEqual({ kind: "unsupported" });
  });

  it("409 RUN_HELD names who holds it", async () => {
    const heldBy = { process: "other:9:1", computer: "devbox", since: "2026-12-11T10:00:00Z" };
    expect(await claim(answer(409, { code: "RUN_HELD", heldBy }).fetchImpl)).toEqual({ kind: "held", heldBy });
  });

  it("any other answer throws: no launch on a claim that could not be made", async () => {
    await expect(claim(answer(500, { error: "boom" }).fetchImpl)).rejects.toThrow(/refused the run claim \(500\): boom/);
    await expect(claim(answer(409, { code: "SOMETHING_ELSE" }).fetchImpl)).rejects.toThrow(/409 SOMETHING_ELSE/);
  });
});

// ─── the worker ───────────────────────────────────────────────────────────────

let home: string;
let oldHome: string | undefined;
let root: string;
let out: string;
const workers: Array<{ stop(): void }> = [];

beforeEach(() => {
  oldHome = process.env.HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wc-home-")));
  process.env.HOME = home;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wc-root-")));
  out = path.join(root, "out");
  fs.mkdirSync(out);
});

afterEach(() => {
  process.env.HOME = oldHome;
  for (const w of workers.splice(0)) w.stop();
});

/**
 * A `claude` that names its conversation, writes its GitHub broker env, then
 * waits up to 10 s; SIGINT and SIGTERM are written down.
 */
const longClaude = () => {
  const bin = path.join(root, "fake-claude.sh");
  fs.writeFileSync(
    bin,
    `#!/bin/sh
case " $* " in *" --resume "*) echo resumed ;; *) echo started ;; esac >> "${out}/runs.log"
trap 'echo int >> "${out}/signals"; exit 130' INT
trap 'echo term >> "${out}/signals"; exit 143' TERM
echo '{"type":"system","subtype":"init","session_id":"cc-1"}'
printf '%s|%s' "$SYNAP_GH_SOCK" "$SYNAP_GH_RUN" > "${out}/gh-env.tmp" && mv "${out}/gh-env.tmp" "${out}/gh-env"
i=0; while [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done
`,
    { mode: 0o755 }
  );
  return bin;
};

interface Call {
  tool: string;
  args: Record<string, unknown>;
  headers: Record<string, string>;
}

/** A pod: orient hands S; its reply carries `fenced` once set; the room holds `room`. */
function pod() {
  const calls: Call[] = [];
  const state = {
    fenced: undefined as string | undefined,
    room: [] as Array<Record<string, unknown>>,
    /** The orient reply is cut by the reply cap (its headers still arrive). */
    capped: false,
    /** The session declares a design outcome (a `--bg` run). */
    design: false,
    /** The handed list is cut at its cap (`countIsLowerBound`). */
    lowerBound: false,
    /** The pod's clock on its replies (the `Date` header), when set. */
    podDate: undefined as string | undefined,
    /** What orient hands this agent (a hand-back is `{resume: true, quietSince}`). */
    item: { id: S, goal: "g" } as Record<string, unknown> | null,
  };
  const mcp: McpCallClient = {
    async call(tool, args = {}, extras = {}) {
      calls.push({ tool, args, headers: extras.headers ?? {} });
      if (tool === "synap_orient") {
        const headers = new Headers({
          ...(state.fenced ? { "X-Synap-Fenced": state.fenced } : {}),
          ...(state.podDate ? { Date: state.podDate } : {}),
        });
        if (state.capped) throw new McpReplyCappedError("synap_orient", 99_999, 16_000, null, headers);
        return {
          isError: false,
          text: JSON.stringify({
            startHere: {
              handedToYou: { count: state.item ? 1 : 0, countIsLowerBound: state.lowerBound, items: state.item ? [state.item] : [] },
            },
          }),
          headers,
        };
      }
      if (tool === "synap_get_session") {
        const outcomes = state.design ? [{ key: "design", kind: "design", label: "Design" }] : [];
        return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes } }) };
      }
      if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: state.room }) };
      return { isError: false, text: "{}" };
    },
  };
  return { mcp, calls, state };
}

const until = async (cond: () => boolean, ms = 5_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

const runToken = (env: string) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const [sock, pass] = env.split("|");
    execFile(path.join(stateDir(AGENT), "bin", "synap-gh-token"), [], { env: { SYNAP_GH_SOCK: sock, SYNAP_GH_RUN: pass, PATH: "/usr/bin:/bin" } }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    );
  });

const mk = (
  p: ReturnType<typeof pod>,
  claim: (sessionId: string, proc: string) => Promise<RunClaim>,
  lines: string[] = [],
  extra: Partial<WorkerDeps> = {},
  wopts: Partial<WorkerOptions> = {}
) => {
  const worker = createWorker(
    { agent: AGENT, cwd: root, claudeBin: longClaude(), protocols: "code,work-folder", workRoot: path.join(root, "work"), ...wopts },
    {
      mcp: p.mcp,
      podUrl: "https://pod.example",
      apiKey: "k",
      selfAgentId: "self",
      claim,
      githubPass: () => ({ get: async () => "ghs_app" }),
      say: (l) => lines.push(l),
      ...extra,
    }
  );
  workers.push(worker);
  return worker;
};

describe("the worker claims a run before it launches it", () => {
  it("claims with the SAME process its run's MCP config names (X-Synap-Process)", async () => {
    const p = pod();
    const claims: string[] = [];
    const w = mk(p, async (_s, proc) => {
      claims.push(proc);
      return { kind: "claimed", epoch: 1 };
    });
    await w.tick();
    const config = JSON.parse(fs.readFileSync(path.join(stateDir(AGENT), `mcp-${S}.json`), "utf8"));
    expect(claims).toEqual([w.state.runs[S].process]);
    expect(config.mcpServers["synap-worker"].headers["X-Synap-Process"]).toBe(claims[0]);
  });

  it("RUN_HELD: nothing starts, nothing is recorded, the room hears it once; the next tick asks again", async () => {
    const p = pod();
    const lines: string[] = [];
    let asked = 0;
    const w = mk(
      p,
      async () => {
        asked++;
        return { kind: "held", heldBy: { process: "other:9:1", computer: "devbox" } };
      },
      lines
    );
    await w.tick();
    await w.tick();
    expect(asked).toBe(2);
    expect(w.state.runs[S]).toBeUndefined();
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    const posts = p.calls.filter((c) => c.tool === "synap_post_message");
    expect(posts).toHaveLength(1);
    expect(posts[0].args.content).toMatch(/a run on devbox works this session/);
    expect(lines.filter((l) => l.includes("not launched: another run works it"))).toHaveLength(1);
  });

  it("cli_outdated: nothing starts, the update line is said once, and the worker polls slowly until a claim goes through", async () => {
    const lines: string[] = [];
    let answer: RunClaim = { kind: "outdated", minimum: "1.13.1", current: "1.12.0" };
    const w = mk(pod(), async () => answer, lines);
    await w.tick();
    await w.tick();
    expect(w.state.runs[S]).toBeUndefined();
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    expect(lines.filter((l) => l.includes("synap update"))).toHaveLength(1);
    expect(w.outdated()).toBe(true);
    answer = { kind: "claimed", epoch: 1 };
    await w.tick();
    expect(w.outdated()).toBe(false);
    expect(w.state.runs[S].status).toBe("running");
  });

  it("a claim that could not be made starts nothing (asked again next tick)", async () => {
    const lines: string[] = [];
    const w = mk(pod(), async () => {
      throw new Error("the pod refused the run claim (500)");
    }, lines);
    await w.tick();
    expect(w.state.runs[S]).toBeUndefined();
    expect(fs.existsSync(path.join(out, "runs.log"))).toBe(false);
    expect(lines.join("\n")).toMatch(/not launched: the pod refused the run claim \(500\)/);
  });
});

describe("a run the poll says was replaced (X-Synap-Fenced)", () => {
  const lines = () => fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("\n");

  it("whatever the host's case (the pod lowercases it): SIGINT, its GitHub pass revoked at once, ends superseded with only its end reported; its conversation never resumed", async () => {
    const p = pod();
    const w = mk(p, async () => ({ kind: "claimed", epoch: 1 }));
    await w.tick();
    await until(() => fs.existsSync(path.join(out, "gh-env")));
    const ghEnv = fs.readFileSync(path.join(out, "gh-env"), "utf8");
    expect((await runToken(ghEnv)).stdout).toBe("ghs_app");

    // The record keeps this computer's host as it is; the header carries it in another case.
    p.state.fenced = `someone-else:1:1, ${w.state.runs[S].process!.toUpperCase()}`;
    await w.tick();
    // Revoked by the poll itself, before the run has even ended.
    const refused = await runToken(ghEnv);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).not.toContain("ghs_app");
    await w.waitForChildren();

    expect(fs.readFileSync(path.join(out, "signals"), "utf8")).toMatch(/^int/);
    expect(w.state.runs[S].status).toBe("superseded");
    expect(w.state.runs[S].result).toMatch(/^replaced/);
    // Its end is reported (state ended), but no Result line and no claimed deliverable: the pod refuses its writes.
    const ends = p.calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended");
    expect(ends.map((c) => c.tool)).toEqual(["synap_get_session"]);
    expect(p.calls.some((c) => c.tool === "synap_post_message" || c.tool === "synap_update_session")).toBe(false);
  }, 20_000);

  /** A worker whose run on S was replaced (superseded, its end settled), and its claim answers. */
  const replaced = async (p: ReturnType<typeof pod>) => {
    const c = { answer: { kind: "claimed", epoch: 1 } as RunClaim, asked: 0 };
    const w = mk(p, async () => (c.asked++, c.answer));
    await w.tick();
    await until(() => fs.existsSync(path.join(out, "gh-env")));
    p.state.fenced = w.state.runs[S].process!;
    await w.tick();
    await w.waitForChildren();
    expect(w.state.runs[S].status).toBe("superseded");
    p.state.fenced = undefined;
    return { w, c };
  };

  it("a replaced session handed to this agent all along is the replacing run's: no claim, no run on its finishing or on a room message (the room told once)", async () => {
    const p = pod();
    const { w, c } = await replaced(p);
    const claims = c.asked;
    p.state.room = [{ id: "m1", content: "please continue", timestamp: new Date(Date.now() + 60_000).toISOString(), routedTeammateId: "person" }];
    await w.tick();
    await w.tick();
    expect(c.asked).toBe(claims);
    expect(lines()).toEqual(["started"]);
    expect(p.calls.filter((c) => c.tool === "synap_post_message" && c.args.content === SUPERSEDED_ROOM_LINE)).toHaveLength(1);
  }, 30_000);

  /**
   * As the waker runs it: a `--once` worker claims S (the pod granting it at `claimedAt`), its HEARTBEAT
   * hears the fence from a reply whose list is `listed` (cut at its cap with `capped`), and the process ends.
   */
  const onceReplaced = async (p: ReturnType<typeof pod>, o: { claimedAt?: string; listed: Record<string, unknown> | null; capped?: boolean }) => {
    const w1 = mk(p, async () => ({ kind: "claimed", epoch: 1, ...(o.claimedAt ? { claimedAt: o.claimedAt } : {}) }), [], {}, { once: true });
    await w1.tick();
    await until(() => fs.existsSync(path.join(out, "gh-env")));
    p.state.fenced = w1.state.runs[S].process!;
    p.state.item = o.listed;
    p.state.lowerBound = o.capped ?? false;
    await w1.heartbeat();
    await w1.waitForChildren();
    expect(w1.state.runs[S].status).toBe("superseded");
    p.state.fenced = undefined;
    p.state.lowerBound = false;
    return w1;
  };
  /** The waker's NEXT `--once` worker (a new instance, the state file its memory), its claims counted. */
  const nextWorker = (p: ReturnType<typeof pod>) => {
    const c = { asked: 0 };
    const w = mk(p, async () => (c.asked++, { kind: "claimed" as const, epoch: 2 }), [], {}, { once: true });
    return { w, c };
  };

  it("an older pod (no handedAt): S missing from the very reply that fenced it is a hand-away; the next --once worker that finds S handed starts a FRESH run", async () => {
    const p = pod();
    const w1 = await onceReplaced(p, { listed: null });
    expect(w1.state.runs[S].leftAt).toBeDefined();
    p.state.item = { id: S, goal: "g" };
    const { w, c } = nextWorker(p);
    await w.tick();
    await until(() => lines().length === 2);
    expect(c.asked).toBe(1);
    expect(lines()).toEqual(["started", "started"]);
    w.stop();
    await w.waitForChildren();
  }, 30_000);

  it("an older pod: S still listed by the fencing reply (taken over by this same agent elsewhere), or missing from a list cut at its cap: never a hand-back", async () => {
    for (const fence of [{ listed: { id: S, goal: "g" } }, { listed: null, capped: true }]) {
      fs.rmSync(path.join(home, ".synap"), { recursive: true, force: true });
      fs.rmSync(path.join(out, "runs.log"), { force: true });
      fs.rmSync(path.join(out, "gh-env"), { force: true });
      const p = pod();
      const w1 = await onceReplaced(p, fence);
      expect(w1.state.runs[S].leftAt).toBeUndefined();
      p.state.item = { id: S, goal: "g" };
      const { w, c } = nextWorker(p);
      await w.tick();
      await w.tick();
      expect(c.asked).toBe(0);
      expect(lines()).toEqual(["started"]);
    }
  }, 40_000);

  it("an older pod: S missing from a LATER reply (a list cut at its cap hides it) is not a hand-away", async () => {
    const p = pod();
    await onceReplaced(p, { listed: { id: S, goal: "g" } });
    p.state.item = null;
    p.state.lowerBound = true;
    const hidden = nextWorker(p);
    await hidden.w.tick();
    p.state.item = { id: S, goal: "g" };
    p.state.lowerBound = false;
    const shown = nextWorker(p);
    await shown.w.tick();
    expect(hidden.c.asked + shown.c.asked).toBe(0);
    expect(lines()).toEqual(["started"]);
  }, 30_000);

  it("handedAt (pod clock) after the replaced run's claim (pod clock) is a hand-back, even when the laptop heard of its replacement only after it (asleep through X -> Y -> X); before the claim it is not", async () => {
    const p = pod();
    const claimedAt = Date.now() - 2 * 3_600_000;
    // The laptop slept: the fence reaches it an hour after the hand-back.
    p.state.podDate = new Date(claimedAt + 60 * 60_000).toUTCString();
    await onceReplaced(p, { claimedAt: new Date(claimedAt).toISOString(), listed: { id: S, goal: "g", handedAt: new Date(claimedAt + 10 * 60_000).toISOString() } });
    // Handed before the claim (a takeover by this same agent keeps the old handedAt): nothing.
    p.state.item = { id: S, goal: "g", handedAt: new Date(claimedAt - 60_000).toISOString() };
    const early = nextWorker(p);
    await early.w.tick();
    expect(early.c.asked).toBe(0);
    expect(lines()).toEqual(["started"]);
    // Handed back after the claim (and before the fence was heard): a FRESH run.
    p.state.item = { id: S, goal: "g", handedAt: new Date(claimedAt + 10 * 60_000).toISOString() };
    const back = nextWorker(p);
    await back.w.tick();
    await until(() => lines().length === 2);
    expect(back.c.asked).toBe(1);
    expect(lines()).toEqual(["started", "started"]);
    back.w.stop();
    await back.w.waitForChildren();
  }, 30_000);

  it("with handedAt from the pod, a hand-away seen at the fence does not decide: the roster time does", async () => {
    const p = pod();
    const claimedAt = Date.now() - 3_600_000;
    await onceReplaced(p, { claimedAt: new Date(claimedAt).toISOString(), listed: null });
    p.state.item = { id: S, goal: "g", handedAt: new Date(claimedAt - 60_000).toISOString() };
    const { w, c } = nextWorker(p);
    await w.tick();
    expect(c.asked).toBe(0);
    expect(lines()).toEqual(["started"]);
  }, 30_000);

  it("gone stale after it last looked (a `resume` item quiet since then) is a hand-back too", async () => {
    const p = pod();
    const { w } = await replaced(p);
    p.state.item = { id: S, goal: "g", resume: true, quietSince: new Date(Date.now() + 60_000).toISOString() };
    await w.tick();
    await until(() => lines().length === 2);
    expect(lines()).toEqual(["started", "started"]);
    w.stop();
    await w.waitForChildren();
  }, 30_000);

  it("the --once heartbeat reads it too, even from a reply the reply cap cut", async () => {
    const p = pod();
    const w = mk(p, async () => ({ kind: "claimed", epoch: 1 }));
    await w.tick();
    await until(() => fs.existsSync(path.join(out, "gh-env")));
    p.state.fenced = w.state.runs[S].process!;
    p.state.capped = true;
    await w.heartbeat();
    await w.waitForChildren();
    expect(fs.readFileSync(path.join(out, "signals"), "utf8")).toMatch(/^int/);
    expect(w.state.runs[S].status).toBe("superseded");
  }, 20_000);

  it("a design (--bg) run is stopped with `claude stop` and ends superseded, its end reported", async () => {
    const p = pod();
    p.state.design = true;
    const calls: string[][] = [];
    const exec: ExecFn = async (_bin, args) => {
      calls.push(args);
      if (args[0] === "--bg") return { code: 0, stdout: "backgrounded · abcdef12\n", stderr: "" };
      if (args[0] === "agents") return { code: 0, stdout: JSON.stringify([{ id: "abcdef12", state: "working" }]), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    let answer: RunClaim = { kind: "claimed", epoch: 1 };
    const w = mk(p, async () => answer, [], { exec });
    await w.tick();
    expect(w.state.runs[S]).toMatchObject({ status: "running", mode: "bg", bgId: "abcdef12" });
    p.state.fenced = w.state.runs[S].process!;
    answer = { kind: "held", heldBy: { process: "other-box:9:1", computer: "devbox" } };
    await w.tick();
    expect(calls).toContainEqual(["stop", "abcdef12"]);
    expect(w.state.runs[S].status).toBe("superseded");
    expect(p.calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended").map((c) => c.tool)).toEqual(["synap_get_session"]);
    expect(p.calls.some((c) => c.tool === "synap_post_message" && String(c.args.content).startsWith("Result"))).toBe(false);
    expect(calls.filter((a) => a[0] === "--bg")).toHaveLength(1);
  });

  it("a fenced key that names no run of this worker changes nothing", async () => {
    const p = pod();
    const w = mk(p, async () => ({ kind: "claimed", epoch: 1 }));
    await w.tick();
    await until(() => fs.existsSync(path.join(out, "gh-env")));
    p.state.fenced = "someone-else:1:1";
    await w.tick();
    expect(w.state.runs[S].status).toBe("running");
    expect(w.state.runs[S].supersededAt).toBeUndefined();
    expect(fs.existsSync(path.join(out, "signals"))).toBe(false);
    w.stop();
    await w.waitForChildren();
  }, 20_000);
});

describe("heldRoomLine names this computer by its pod name", () => {
  it("the pod's name in the line; the hostname still tells an earlier run here apart", () => {
    expect(heldRoomLine("MacBook-Pro.local", { process: "macbook-pro.local:42:1" }, "Studio Mac")).toMatch(/an earlier run of this session on Studio Mac is still finishing/);
    expect(heldRoomLine("MacBook-Pro.local", { process: "devbox:9:1", computer: "devbox" }, "Studio Mac")).toMatch(/^Not started on Studio Mac: a run on devbox/);
  });
});

describe("heldRoomLine", () => {
  it("names the holder's computer, never a raw time; a run on this computer reads as an earlier run still finishing", () => {
    const other = heldRoomLine("MacBook-Pro.local", { process: "devbox:9:1", computer: "devbox", since: "2026-12-11T10:00:00.000Z" });
    expect(other).toBe("Not started on MacBook-Pro.local: a run on devbox works this session. It starts here only once that run has ended.");
    expect(other).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(heldRoomLine("MacBook-Pro.local", { process: "macbook-pro.local:42:1", computer: "MacBook Pro" })).toMatch(/an earlier run of this session on MacBook-Pro\.local is still finishing/);
  });
});
