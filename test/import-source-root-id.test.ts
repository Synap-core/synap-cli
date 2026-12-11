/**
 * Stable identity on re-import (wave 2): `synap import <folder>` sends a
 * `sourceRootId` on /import/analyze and /import/enqueue-corpus (never on the
 * per-file capture calls), the same on every run of the same folder.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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

import {
  importData,
  deriveSourceRootId,
  resolveSourceRootId,
  validateSourceId,
  SOURCE_ROOT_ID_RE,
} from "../src/commands/import.js";

class ExitSignal extends Error {}
let root: string;
let stdout: string[];
let exitCode: number | undefined;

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
  root = mkdtempSync(join(tmpdir(), "synap-srcid-"));
  hubPost.mockClear();
  exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void stdout.push(a.map(String).join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
    exitCode = c;
    throw new ExitSignal("exit");
  }) as never);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("derived default id", () => {
  it("is stable for one path, differs for another, and matches the pod's shape", () => {
    const a = folder("a", 1);
    const b = folder("b", 1);
    expect(deriveSourceRootId(a)).toBe(deriveSourceRootId(a));
    expect(deriveSourceRootId(a)).not.toBe(deriveSourceRootId(b));
    expect(deriveSourceRootId(a)).toMatch(SOURCE_ROOT_ID_RE);
    expect(deriveSourceRootId(a)).toMatch(/^dir:[0-9a-f]{16}$/);
  });
  it("a sub-folder is another root (different id)", () => {
    const a = folder("a", 1);
    const sub = join(a, "sub");
    mkdirSync(sub);
    expect(deriveSourceRootId(sub)).not.toBe(deriveSourceRootId(a));
  });
  it("only ONE directory input gets a default", () => {
    const a = folder("a", 1);
    expect(resolveSourceRootId([a])).toBe(deriveSourceRootId(a));
    expect(resolveSourceRootId([a, a])).toBeUndefined();
    expect(resolveSourceRootId([join(a, "n0.md")])).toBeUndefined();
    expect(resolveSourceRootId(["https://example.com/x"])).toBeUndefined();
  });
});

describe("--source-id", () => {
  it("overrides the default and is validated", () => {
    const a = folder("a", 1);
    expect(resolveSourceRootId([a], "my.vault:1")).toBe("my.vault:1");
    expect(() => validateSourceId("has space")).toThrow(/Invalid --source-id/);
    expect(() => validateSourceId("")).toThrow();
    expect(() => validateSourceId("x".repeat(201))).toThrow();
  });
  it("a bad id exits 1 before any request", async () => {
    const a = folder("a", 2);
    await run(a, { sourceId: "bad id!" });
    expect(exitCode).toBe(1);
    expect(hubPost).not.toHaveBeenCalled();
  });
});

describe("wire", () => {
  it("analyze carries the same id on two runs, and --json prints it", async () => {
    const a = folder("a", 2);
    const out1 = await run(a, { dryRun: true });
    const first = bodyOf("/import/analyze")!.sourceRootId;
    hubPost.mockClear();
    await run(a, { dryRun: true });
    expect(first).toBe(deriveSourceRootId(a));
    expect(bodyOf("/import/analyze")!.sourceRootId).toBe(first);
    expect(out1.sourceRootId).toBe(first);
  });
  it("enqueue-corpus carries it; --source-id wins; paths are root-relative", async () => {
    const a = folder("a", 3);
    mkdirSync(join(a, "d"));
    writeFileSync(join(a, "d", "x.md"), "# X\n\nbody\n");
    const out = await run(a, { sourceId: "vault-1" });
    const body = bodyOf("/import/enqueue-corpus")!;
    expect(body.sourceRootId).toBe("vault-1");
    expect(out.sourceRootId).toBe("vault-1");
    const paths = (body.items as { path: string }[]).map((i) => i.path).sort();
    expect(paths).toEqual(["d/x.md", "n0.md", "n1.md", "n2.md"]);
  });
  it("no per-file capture call carries it", async () => {
    const a = folder("a", 1);
    await run(a);
    const capture = hubPost.mock.calls.filter((c) => String(c[0]).startsWith("/capture"));
    for (const c of capture) expect((c[1] as Record<string, unknown>).sourceRootId).toBeUndefined();
    expect(hubPost.mock.calls.some((c) => c[0] === "/import/analyze" || c[0] === "/import/enqueue-corpus")).toBe(false);
  });
});
