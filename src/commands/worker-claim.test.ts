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
import type { McpCallClient } from "../lib/mcp-call.js";
import { claimRun, type RunClaim } from "./worker-claim.js";
import { createWorker } from "./worker.js";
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
    const { seen, fetchImpl } = answer(200, { epoch: 3 });
    expect(await claim(fetchImpl)).toEqual({ kind: "claimed", epoch: 3 });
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
echo started >> "${out}/runs.log"
trap 'echo int >> "${out}/signals"; exit 130' INT
trap 'echo term >> "${out}/signals"; exit 143' TERM
echo '{"type":"system","subtype":"init","session_id":"cc-1"}'
printf '%s|%s' "$SYNAP_GH_SOCK" "$SYNAP_GH_RUN" > "${out}/gh-env"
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
  const state = { fenced: undefined as string | undefined, room: [] as Array<Record<string, unknown>> };
  const mcp: McpCallClient = {
    async call(tool, args = {}, extras = {}) {
      calls.push({ tool, args, headers: extras.headers ?? {} });
      if (tool === "synap_orient") {
        return {
          isError: false,
          text: JSON.stringify({ startHere: { handedToYou: { count: 1, items: [{ id: S, goal: "g" }] } } }),
          headers: new Headers(state.fenced ? { "X-Synap-Fenced": state.fenced } : {}),
        };
      }
      if (tool === "synap_get_session") {
        return { isError: false, text: JSON.stringify({ session: { id: S, goal: "g", channelId: "room-1" }, outcomes: { status: "ok", outcomes: [] } }) };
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

const mk = (p: ReturnType<typeof pod>, claim: (sessionId: string, proc: string) => Promise<RunClaim>, lines: string[] = []) => {
  const worker = createWorker(
    { agent: AGENT, cwd: root, claudeBin: longClaude(), protocols: "code,work-folder", workRoot: path.join(root, "work") },
    {
      mcp: p.mcp,
      podUrl: "https://pod.example",
      apiKey: "k",
      selfAgentId: "self",
      claim,
      githubToken: { get: async () => "ghs_app" },
      say: (l) => lines.push(l),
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
    expect(posts[0].args.content).toMatch(/another run already works this session on devbox/);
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
  it("gets SIGINT, loses its GitHub pass at once, ends superseded with only its end reported, and is never resumed", async () => {
    const p = pod();
    const w = mk(p, async () => ({ kind: "claimed", epoch: 1 }));
    await w.tick();
    await until(() => fs.existsSync(path.join(out, "gh-env")));
    const ghEnv = fs.readFileSync(path.join(out, "gh-env"), "utf8");
    expect((await runToken(ghEnv)).stdout).toBe("ghs_app");

    p.state.fenced = `someone-else:1:1, ${w.state.runs[S].process}`;
    await w.tick();
    // Revoked by the poll itself, before the run has even ended.
    const refused = await runToken(ghEnv);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).not.toContain("ghs_app");
    await w.waitForChildren();

    expect(fs.readFileSync(path.join(out, "signals"), "utf8")).toMatch(/^int/);
    const rec = w.state.runs[S];
    expect(rec.status).toBe("superseded");
    expect(rec.result).toMatch(/^replaced/);
    // Its end is reported (state ended), but no Result line and no claimed deliverable: the pod refuses its writes.
    const ends = p.calls.filter((c) => c.headers["X-Synap-Runner-State"] === "ended");
    expect(ends.map((c) => c.tool)).toEqual(["synap_get_session"]);
    expect(p.calls.some((c) => c.tool === "synap_post_message" || c.tool === "synap_update_session")).toBe(false);

    // A follow-up in its room after it ended does not resume it.
    p.state.fenced = undefined;
    p.state.room = [{ id: "m1", content: "please continue", timestamp: new Date(Date.now() + 60_000).toISOString(), routedTeammateId: "person" }];
    await w.tick();
    expect(fs.readFileSync(path.join(out, "runs.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(w.state.runs[S].status).toBe("superseded");
  }, 20_000);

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
