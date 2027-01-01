/**
 * `--engine draw|units` reaches the pod on BOTH import doors (/import/analyze
 * under 3 notes, /import/enqueue-corpus from 3), only when the AI reads the
 * notes, and a name the pod does not know stops before any request.
 * Harness shape shared with import-source-root-id.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { hubPost } = vi.hoisted(() => ({
  hubPost: vi.fn(async (path: string) => {
    if (path === "/import/enqueue-corpus") {
      return { queued: true, jobId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301", itemCount: 3 };
    }
    if (path === "/import/analyze") return { operations: [], summary: "nothing to do" };
    return {};
  }),
}));

vi.mock("../src/lib/hub-client.js", () => ({
  hubPost,
  hubGet: vi.fn(async () => ({ workspaces: [] })),
  resolveHubConfig: vi.fn(async () => ({ podUrl: "http://127.0.0.1:1", apiKey: "k", userId: "u" })),
  resolveUserId: vi.fn(async () => "user-1"),
  resolveActiveSessionId: vi.fn(() => undefined),
  renderHubError: vi.fn(),
  HubError: class HubError extends Error {},
}));
vi.mock("../src/lib/approval-poll.js", () => ({
  pollForApproval: vi.fn(async (opts: any) => {
    const data = { jobId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301", state: "completed" };
    opts.onTick?.({ data, elapsedMs: 1 });
    return opts.onApproved(data);
  }),
}));

import { importData, validateEngine, corpusOutcomeLines, IMPORT_ENGINES } from "../src/commands/import.js";

class ExitSignal extends Error {}
let root: string;
let stdout: string[];
let exitCode: number | undefined;
let stderr: string[];

function folder(name: string, n: number): string {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  for (let i = 0; i < n; i++) writeFileSync(join(d, `n${i}.md`), `# N${i}\n\ncontent ${i}\n`);
  return d;
}

async function run(path: string, opts: Record<string, unknown> = {}) {
  stdout = [];
  try {
    await importData([path], { json: true, yes: true, ...opts });
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  }
  const line = stdout.map((l) => l.trim()).find((l) => l.startsWith("{"));
  return line ? JSON.parse(stdout.join("\n")) : undefined;
}

const bodyOf = (p: string) =>
  (hubPost.mock.calls.find((c) => c[0] === p) as unknown[] | undefined)?.[1] as Record<string, unknown> | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "synap-engine-"));
  hubPost.mockClear();
  exitCode = undefined;
  stderr = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void stdout.push(a.map(String).join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void stderr.push(a.map(String).join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
    exitCode = c;
    throw new ExitSignal("exit");
  }) as never);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("--engine", () => {
  it("is sent on /import/analyze when the AI reads the notes", async () => {
    await run(folder("a", 2), { engine: "units" });
    expect(bodyOf("/import/analyze")!.engine).toBe("units");
  });

  it("is sent on /import/enqueue-corpus too", async () => {
    await run(folder("a", 3), { engine: "units" });
    expect(bodyOf("/import/enqueue-corpus")!.engine).toBe("units");
    expect(bodyOf("/import/analyze")).toBeUndefined();
  });

  it("is left out without the flag, so the pod keeps its default", async () => {
    await run(folder("a", 2));
    expect(bodyOf("/import/analyze")).toBeDefined();
    expect("engine" in bodyOf("/import/analyze")!).toBe(false);
    hubPost.mockClear();
    await run(folder("b", 3));
    expect("engine" in bodyOf("/import/enqueue-corpus")!).toBe(false);
  });

  it("is left out with --no-ai: nothing is drawn, so no engine applies", async () => {
    await run(folder("a", 3), { engine: "units", ai: false });
    const body = bodyOf("/import/enqueue-corpus")!;
    expect(body.aiStructure).toBe(false);
    expect("engine" in body).toBe(false);
  });

  it("says on stderr that it is ignored with --no-ai", async () => {
    await run(folder("a", 3), { engine: "units", ai: false });
    const said = stderr.filter((l) => l.includes("--engine is ignored here:"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("--no-ai");
  });

  it("an unknown engine exits 1 before any request", async () => {
    await run(folder("a", 2), { engine: "segment" });
    expect(exitCode).toBe(1);
    expect(hubPost).not.toHaveBeenCalled();
  });

  it("names exactly the pod's engines", () => {
    expect([...IMPORT_ENGINES]).toEqual(["draw", "units"]);
    expect(validateEngine("draw")).toBe("draw");
    expect(() => validateEngine("Units")).toThrow(/Invalid --engine/);
  });
});

describe("printed findings", () => {
  it("shows the gravest first and clips a long message", () => {
    const findings = [
      { severity: "info", message: "x".repeat(2000) },
      ...Array.from({ length: 8 }, (_, i) => ({ severity: "info", message: `info ${i}` })),
      { severity: "warn", message: "late warning" },
      { severity: "blocker", message: "late blocker" },
    ];
    const lines = corpusOutcomeLines({ filesProcessed: 3, filesFailed: 0, findings }).slice(1);
    expect(lines).toHaveLength(8);
    expect(lines.slice(0, 2)).toEqual(["[BLOCKER] late blocker", "[WARN] late warning"]);
    expect(lines[2]).toBe(`[INFO] ${"x".repeat(299)}…`);
  });
});
