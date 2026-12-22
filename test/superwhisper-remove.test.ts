/**
 * `synap import --remove --source superwhisper`: take back an import safely.
 *
 * It deletes real notes, so every refusal is pinned, not just the happy path:
 * a dry run changes nothing; an agent key is refused BEFORE any prompt or call
 * (the pod would file one proposal per note); no terminal and a wrong phrase
 * delete nothing; `--yes` is not a way round the phrase; a delete the pod files
 * for review stops the run after the first; a 404 is "already gone"; any other
 * failure stays in the ledger to retry; progress is saved so a run resumes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HubError, type HubConfig } from "../src/lib/hub-client.js";
import { removeConfirmPhrase, removeSuperwhisperImport } from "../src/lib/superwhisper-remove.js";
import type { GuardIo } from "../src/lib/review-credential.js";

const CFG = { podUrl: "https://pod.example.test", apiKey: "k", userId: "cli" } as HubConfig;
const N = 7;
const ID = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

let dir: string;
const ledgerFile = () => join(dir, "superwhisper.json");
const ledger = () => JSON.parse(readFileSync(ledgerFile(), "utf8")) as { entries: Record<string, { entityId?: string }> };

function writeLedger(extra: Record<string, unknown> = {}) {
  const entries: Record<string, unknown> = {};
  for (let i = 1; i <= N; i++) {
    entries[`rec${i}`] = { recordingId: `rec${i}`, entityId: ID(i), storedAt: `2026-11-0${Math.min(i, 4)}T10:00:00Z`, hasAudio: i !== 3 };
  }
  writeFileSync(ledgerFile(), JSON.stringify({ version: 1, entries: { ...entries, ...extra } }));
}

function io(answer: string, over: Partial<GuardIo> = {}): GuardIo & { asked: string[] } {
  const asked: string[] = [];
  return { asked, isStdinTty: true, isStdoutTty: true, prompt: async (q) => (asked.push(q), answer), ...over };
}

const human = async () => "human" as const;
const agent = async () => "agent" as const;
let out: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sw-remove-"));
  process.env.SYNAP_IMPORT_LEDGER_DIR = dir;
  process.exitCode = undefined;
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")));
  writeLedger();
});
afterEach(() => {
  delete process.env.SYNAP_IMPORT_LEDGER_DIR;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const run = (del: (p: string) => Promise<unknown>, i: GuardIo, classify = human, opts = {}) =>
  removeSuperwhisperImport({ concurrency: 1, ...opts }, { cfg: CFG, io: i, del: del as never, classify });

describe("refusals: nothing is deleted", () => {
  it("dry run counts and deletes nothing, and never asks", async () => {
    const del = vi.fn(async () => ({}));
    const t = io(removeConfirmPhrase(N));
    const r = await run(del, t, human, { dryRun: true });
    expect(r.refused).toBe("dry-run");
    expect(del).not.toHaveBeenCalled();
    expect(t.asked).toEqual([]);
    expect(out.join("\n")).toMatch(new RegExp(`${N} Superwhisper notes`));
    expect(out.join("\n")).toMatch(/6 have their audio/);
  });

  it("an agent key is refused before any prompt or call, with how to sign in", async () => {
    const del = vi.fn(async () => ({}));
    const t = io(removeConfirmPhrase(N));
    const r = await run(del, t, agent);
    expect(r.refused).toBe("agent-key");
    expect(del).not.toHaveBeenCalled();
    expect(t.asked).toEqual([]);
    expect(out.join("\n")).toMatch(/synap login --reconnect/);
    expect(process.exitCode).toBe(1);
  });

  it("no terminal: nothing is asked or deleted", async () => {
    const del = vi.fn(async () => ({}));
    const t = io(removeConfirmPhrase(N), { isStdinTty: false });
    const r = await run(del, t);
    expect(r.refused).toBe("no-terminal");
    expect(del).not.toHaveBeenCalled();
    expect(t.asked).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it.each(["", "y", "yes", "remove all", `remove ${N - 1} notes`, `REMOVE ${N} NOTES`])("the wrong phrase %j deletes nothing", async (typed) => {
    const del = vi.fn(async () => ({}));
    const r = await run(del, io(typed));
    expect(r.refused).toBe("not-confirmed");
    expect(del).not.toHaveBeenCalled();
    expect(Object.keys(ledger().entries)).toHaveLength(N);
  });

  it("an empty ledger says so and does nothing", async () => {
    writeFileSync(ledgerFile(), JSON.stringify({ version: 1, entries: {} }));
    const del = vi.fn(async () => ({}));
    const r = await run(del, io("x"));
    expect(r.refused).toBe("nothing-to-remove");
    expect(del).not.toHaveBeenCalled();
  });
});

describe("the real run", () => {
  it("deletes every listed note once, through the ordinary delete door, and empties the ledger", async () => {
    const del = vi.fn(async () => ({ deleted: true }));
    const r = await run(del, io(removeConfirmPhrase(N)));
    expect(r).toMatchObject({ removed: N, alreadyGone: 0, failed: 0, stoppedForReview: false });
    expect(del.mock.calls.map((c) => c[0]).sort()).toEqual(Array.from({ length: N }, (_, i) => `/entities/${ID(i + 1)}`));
    expect(Object.keys(ledger().entries)).toHaveLength(0);
    expect(process.exitCode).toBeUndefined();
  });

  it("a recording still waiting for review is not a note: it is left alone", async () => {
    writeLedger({ parked: { recordingId: "parked", proposalId: "p-1", storedAt: "2026-11-04T10:00:00Z" } });
    const del = vi.fn(async () => ({}));
    await run(del, io(removeConfirmPhrase(N)));
    expect(del).toHaveBeenCalledTimes(N);
    expect(Object.keys(ledger().entries)).toEqual(["parked"]);
  });

  it("a delete the pod files for review stops the run after the first, and keeps the ledger", async () => {
    const del = vi.fn(async () => ({ status: "proposed", proposalId: "p-9" }));
    const r = await run(del, io(removeConfirmPhrase(N)));
    expect(r.stoppedForReview).toBe(true);
    expect(del).toHaveBeenCalledTimes(1);
    expect(r.removed).toBe(0);
    expect(Object.keys(ledger().entries)).toHaveLength(N);
    expect(process.exitCode).toBe(1);
  });

  it("404 means already gone: counted, and dropped from the ledger", async () => {
    const del = vi.fn(async (p: string) => {
      if (p.endsWith(ID(2))) throw new HubError({ message: "gone", status: 404, rawBody: "", path: p, method: "DELETE" });
      return {};
    });
    const r = await run(del, io(removeConfirmPhrase(N)));
    expect(r).toMatchObject({ removed: N - 1, alreadyGone: 1, failed: 0 });
    expect(Object.keys(ledger().entries)).toHaveLength(0);
  });

  it("any other failure stays in the ledger to retry, and the exit status says so", async () => {
    const del = vi.fn(async (p: string) => {
      if (p.endsWith(ID(5))) throw new HubError({ message: "boom", status: 500, rawBody: "", path: p, method: "DELETE" });
      return {};
    });
    const r = await run(del, io(removeConfirmPhrase(N)));
    expect(r).toMatchObject({ removed: N - 1, failed: 1 });
    expect(Object.values(ledger().entries).map((e) => e.entityId)).toEqual([ID(5)]);
    expect(process.exitCode).toBe(1);
  });

  it("a refused key (403) stops the whole run instead of failing every note", async () => {
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const del = vi.fn(async (p: string) => {
      throw new HubError({ message: "no", status: 403, rawBody: "", path: p, method: "DELETE" });
    });
    const r = await run(del, io(removeConfirmPhrase(N)));
    expect(del).toHaveBeenCalledTimes(1);
    expect(r.failed).toBe(1);
    expect(Object.keys(ledger().entries)).toHaveLength(N);
  });

  it("an interrupted run resumes: only what is still listed is deleted", async () => {
    const first = vi.fn(async (p: string) => {
      if (p.endsWith(ID(4))) throw new HubError({ message: "boom", status: 500, rawBody: "", path: p, method: "DELETE" });
      return {};
    });
    await run(first, io(removeConfirmPhrase(N)));
    process.exitCode = undefined;
    const second = vi.fn(async () => ({}));
    await run(second, io(removeConfirmPhrase(1)));
    expect(second).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith(`/entities/${ID(4)}`, CFG);
    expect(Object.keys(ledger().entries)).toHaveLength(0);
  });
});
