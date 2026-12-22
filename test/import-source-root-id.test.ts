/**
 * Stable identity on re-import (wave 2): `synap import <folder>` sends a
 * `sourceRootId` on /import/analyze and /import/enqueue-corpus (never on the
 * per-file capture calls), the same on every run of the same folder.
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

describe("the id file the folder keeps", () => {
  const idFile = (d: string) => join(d, ".synap", "import-source.json");
  const keptId = (d: string) => JSON.parse(readFileSync(idFile(d), "utf8")).sourceId as string;
  const putId = (d: string, content: string) => {
    mkdirSync(join(d, ".synap"), { recursive: true });
    writeFileSync(idFile(d), content);
  };
  const sent = (p = "/import/analyze") => bodyOf(p)!.sourceRootId;
  const original = hubPost.getMockImplementation()!;
  /** The pod takes the two-note batch: analyze has one operation, apply creates it. */
  const accepting = () =>
    hubPost.mockImplementation((async (path: string) => {
      if (path === "/import/analyze") return { operations: [{ op: "create_entity" }] };
      if (path === "/import/apply") return { created: 1 };
      return original(path);
    }) as never);
  let said: string[];

  beforeEach(() => {
    accepting();
    said = [];
    vi.mocked(console.error).mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(" ")));
  });
  afterEach(() => {
    hubPost.mockImplementation(original);
  });

  it("is written after the pod accepts, and a moved folder keeps the id", async () => {
    const a = folder("a", 2);
    const first = deriveSourceRootId(a);
    await run(a);
    expect(sent()).toBe(first);
    expect(keptId(a)).toBe(first);
    expect(JSON.parse(readFileSync(idFile(a), "utf8")).about).toContain("safe to keep");

    const moved = join(root, "moved");
    renameSync(a, moved);
    hubPost.mockClear();
    await run(moved);
    expect(deriveSourceRootId(moved)).not.toBe(first);
    expect(sent()).toBe(first);
  });

  it("is written once the background import is queued", async () => {
    const a = folder("a", 3);
    await run(a);
    expect(keptId(a)).toBe(sent("/import/enqueue-corpus"));
  });

  it("an id already there is sent and left as it is", async () => {
    const a = folder("a", 2);
    const content = JSON.stringify({ sourceId: "kept-1" });
    putId(a, content);
    await run(a);
    expect(sent()).toBe("kept-1");
    expect(readFileSync(idFile(a), "utf8")).toBe(content);
  });

  it("--dry-run writes nothing, even for an unchanged re-import", async () => {
    const a = folder("a", 2);
    hubPost.mockImplementation((async () => ({ operations: [], reimport: { unchanged: 2 } })) as never);
    await run(a, { dryRun: true });
    expect(existsSync(idFile(a))).toBe(false);
    await run(a);
    expect(keptId(a)).toBe(deriveSourceRootId(a));
  });

  it("a failed import writes nothing; the next accepted one does", async () => {
    const a = folder("a", 2);
    hubPost.mockImplementation((async () => {
      throw new Error("pod down");
    }) as never);
    await run(a);
    expect(existsSync(idFile(a))).toBe(false);
    accepting();
    await run(a);
    expect(existsSync(idFile(a))).toBe(true);
  });

  it("--source-id wins and is not written", async () => {
    const a = folder("a", 2);
    await run(a, { sourceId: "vault-1" });
    expect(sent()).toBe("vault-1");
    expect(existsSync(idFile(a))).toBe(false);

    putId(a, JSON.stringify({ sourceId: "kept-1" }));
    hubPost.mockClear();
    await run(a, { sourceId: "vault-1" });
    expect(sent()).toBe("vault-1");
    expect(keptId(a)).toBe("kept-1");
    hubPost.mockClear();
    await run(a);
    expect(sent()).toBe("kept-1");
  });

  it(".synap/ is never imported", async () => {
    const a = folder("a", 2);
    await run(a);
    expect(existsSync(idFile(a))).toBe(true);
    writeFileSync(join(a, ".synap", "inside.md"), "# Not a note\n");
    hubPost.mockClear();
    await run(a);
    const paths = (bodyOf("/import/analyze")!.items as { path: string }[]).map((i) => i.path).sort();
    expect(paths).toEqual(["n0.md", "n1.md"]);
  });

  it("a folder it cannot write into is said, and the import goes on", async () => {
    const a = folder("a", 2);
    // A dot folder that leads nowhere: reading finds no file, the write fails (even as root).
    symlinkSync(join(root, "gone", "gone"), join(a, ".synap"));
    const out = await run(a);
    expect(out.imported[0].status).toBe("stored");
    expect(said.filter((s) => s.includes("Could not write"))).toHaveLength(1);
  });

  it("an id file that does not parse is said and left alone", async () => {
    const a = folder("a", 2);
    putId(a, "{ not json");
    await run(a);
    expect(sent()).toBe(deriveSourceRootId(a));
    expect(readFileSync(idFile(a), "utf8")).toBe("{ not json");
    expect(said.some((s) => s.includes("Could not read"))).toBe(true);
  });
});
