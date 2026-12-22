/**
 * `synap import`: one door, whatever the source.
 *
 * Pins (1) a Superwhisper folder is recognised without `--source`, and an
 * ordinary notes folder is not; (2) `--job-status <id>` reads the Superwhisper
 * store when this computer's ledger knows the job and the corpus store when it
 * does not; (3) both reach the real dispatch, `importData` and
 * `importJobStatusAnySource`, not just the helpers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const sw = vi.hoisted(() => ({
  store: vi.fn(async () => undefined),
  status: vi.fn(async () => undefined),
}));

vi.mock("../src/lib/superwhisper-import.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/superwhisper-import.js")>();
  return { ...actual, importSuperwhisperStoreFirst: sw.store, importSuperwhisperJobStatus: sw.status };
});

import { isPendingSuperwhisperJob, looksLikeSuperwhisper } from "../src/lib/superwhisper-import.js";
import { importData, importJobStatusAnySource } from "../src/commands/import.js";

const JOB = "22222222-2222-4222-8222-222222222222";
let root: string;

function clip(dir: string, files: string[]): string {
  mkdirSync(dir, { recursive: true });
  for (const f of files) writeFileSync(join(dir, f), f === "meta.json" ? "{}" : "x");
  return dir;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "import-one-door-"));
  process.env.SYNAP_IMPORT_LEDGER_DIR = join(root, "ledger");
  sw.store.mockClear();
  sw.status.mockClear();
});
afterEach(() => {
  delete process.env.SYNAP_IMPORT_LEDGER_DIR;
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("looksLikeSuperwhisper", () => {
  it("a folder of clips, and a single clip, are Superwhisper", () => {
    const rec = join(root, "recordings");
    clip(join(rec, "1700000000"), ["meta.json", "output.wav"]);
    expect(looksLikeSuperwhisper([rec])).toBe(true);
    expect(looksLikeSuperwhisper([join(rec, "1700000000")])).toBe(true);
  });
  it("is not fooled by lookalikes", () => {
    const notes = join(root, "notes");
    clip(join(notes, "a"), ["meta.json"]); // meta.json but no audio
    clip(join(root, "audio", "b"), ["output.wav"]); // audio but no meta.json
    writeFileSync(join(root, "one.md"), "# hi");
    expect(looksLikeSuperwhisper([notes])).toBe(false);
    expect(looksLikeSuperwhisper([join(root, "audio")])).toBe(false);
    expect(looksLikeSuperwhisper([join(root, "one.md")])).toBe(false);
    expect(looksLikeSuperwhisper([join(root, "missing")])).toBe(false);
    expect(looksLikeSuperwhisper([])).toBe(false);
  });
  it("several inputs are ordinary files, never a recordings root", () => {
    const rec = join(root, "recordings");
    clip(join(rec, "1"), ["meta.json", "output.wav"]);
    expect(looksLikeSuperwhisper([rec, join(root, "x")])).toBe(false);
  });
});

describe("isPendingSuperwhisperJob", () => {
  it("true only for a job this computer's ledger holds", () => {
    expect(isPendingSuperwhisperJob(JOB)).toBe(false); // no ledger at all
    mkdirSync(join(root, "ledger"), { recursive: true });
    writeFileSync(
      join(root, "ledger", "superwhisper.json"),
      JSON.stringify({ version: 1, entries: {}, pendingJobs: [{ jobId: JOB, recordingIds: [], submittedAt: "2026-12-21T00:00:00Z" }] })
    );
    expect(isPendingSuperwhisperJob(JOB)).toBe(true);
    expect(isPendingSuperwhisperJob("33333333-3333-4333-8333-333333333333")).toBe(false);
  });
});

describe("the real dispatch", () => {
  it("importData sends a recordings folder to the Superwhisper adapter with no --source", async () => {
    const rec = join(root, "recordings");
    clip(join(rec, "1700000000"), ["meta.json", "output.wav"]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await importData([rec], { yes: true } as never);
    expect(sw.store).toHaveBeenCalledTimes(1);
    expect(sw.store).toHaveBeenCalledWith([rec], expect.objectContaining({ yes: true }));
  });

  it("--job-status goes to the Superwhisper store when the ledger knows the job", async () => {
    mkdirSync(join(root, "ledger"), { recursive: true });
    writeFileSync(
      join(root, "ledger", "superwhisper.json"),
      JSON.stringify({ version: 1, entries: {}, pendingJobs: [{ jobId: JOB, recordingIds: [], submittedAt: "2026-12-21T00:00:00Z" }] })
    );
    await importJobStatusAnySource(JOB, {} as never);
    expect(sw.status).toHaveBeenCalledWith(JOB, expect.anything());
  });

  it("--job-status of an unknown id is NOT read as a Superwhisper job", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    await importJobStatusAnySource("not-a-uuid", {} as never).catch(() => undefined);
    expect(sw.status).not.toHaveBeenCalled();
  });
});
