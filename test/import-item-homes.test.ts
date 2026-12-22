/**
 * `synap import` names a space only when the person chose one (wave 1 of the
 * intake plan, decision 1ca54306):
 *
 *  - the batch and corpus doors never send the saved default space; the
 *    per-file capture door keeps it (it has no per-item routing, and a key
 *    limited to spaces is fenced on the space it is sent), after the file's
 *    --home-map space and --workspace;
 *  - `--home-map` gives each matching file its own `workspaceId` instead of
 *    rewriting its path for the pod's folder heuristic;
 *  - the pod's "needs a home" refusal prints as one line per file.
 *
 * Network-free: the hub transport is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SAVED_WS = "11111111-1111-4111-8111-111111111111";
const BUILDER = "22222222-2222-4222-8222-222222222222";
const CONTENT = "33333333-3333-4333-8333-333333333333";

const h = vi.hoisted(() => {
  class HubError extends Error {
    status: number;
    detail?: string;
    body?: unknown;
    constructor(message: string, status: number, detail?: string, body?: unknown) {
      super(message);
      this.status = status;
      this.detail = detail;
      this.body = body;
    }
  }
  const state = { refuseAnalyze: null as null | Error };
  return {
    HubError,
    state,
    hubPost: vi.fn(async (path: string) => {
      if (path === "/capture/structure")
        return { proposals: [{ profileSlug: "note", title: "Note" }] };
      if (path === "/capture/execute") return { entitiesCreated: 1 };
      if (path === "/import/analyze") {
        if (state.refuseAnalyze) throw state.refuseAnalyze;
        return { operations: [], summary: "nothing" };
      }
      return {};
    }),
  };
});

vi.mock("../src/lib/hub-client.js", () => ({
  hubPost: h.hubPost,
  hubGet: vi.fn(async () => ({
    workspaces: [
      { id: "22222222-2222-4222-8222-222222222222", name: "Builder" },
      { id: "33333333-3333-4333-8333-333333333333", name: "Content OS" },
    ],
  })),
  resolveHubConfig: vi.fn(async () => ({
    podUrl: "https://sillage.pod.synap.live",
    apiKey: "test-key",
    userId: "user-1",
    // The saved default space: never an import's pin.
    workspaceId: "11111111-1111-4111-8111-111111111111",
  })),
  resolveUserId: vi.fn(async () => "user-1"),
  resolveActiveSessionId: vi.fn(() => undefined),
  renderHubError: vi.fn(),
  HubError: h.HubError,
}));

import {
  applyHomeMapToBatchItems,
  homeForPath,
  importData,
  needsAHomeLines,
  parseHomeMap,
  resolveHomeMapPairs,
} from "../src/commands/import.js";

let dir: string;
let stdout: string[];
class ExitSignal extends Error {}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "synap-import-homes-"));
  h.hubPost.mockClear();
  h.state.refuseAnalyze = null;
  stdout = [];
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitSignal(String(code ?? 0));
  }) as never);
  const capture = (...a: unknown[]) => {
    stdout.push(a.map(String).join(" "));
  };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const run = async (inputs: string[], opts: Record<string, unknown> = {}) => {
  try {
    await importData(inputs, { yes: true, ...opts } as never);
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  }
};
const bodyOf = (path: string) =>
  h.hubPost.mock.calls.find((c) => c[0] === path)?.[1] as Record<string, unknown>;

describe("the per-file capture door: --home-map, else --workspace, else the saved default", () => {
  it("keeps the saved default space as the hint and the ambient, as before", async () => {
    const file = join(dir, "note.md");
    writeFileSync(file, "# Note\nSomething worth keeping.");
    await run([file], { json: true });
    expect(bodyOf("/capture/structure").workspaceId).toBe(SAVED_WS);
    expect(bodyOf("/capture/execute")).toMatchObject({
      workspaceId: SAVED_WS,
      workspaceRouting: "auto",
    });
  });

  it("a single file's --home-map space is its pin", async () => {
    mkdirSync(join(dir, "Projects"));
    writeFileSync(join(dir, "Projects", "a.md"), "Alpha plan.");
    await run([dir], { json: true, homeMap: "Projects=Builder", workspace: CONTENT });
    expect(bodyOf("/capture/structure").workspaceId).toBe(BUILDER);
    expect(bodyOf("/capture/execute").workspaceId).toBe(BUILDER);
    expect(bodyOf("/capture/execute")).not.toHaveProperty("workspaceRouting");
  });

  it("--workspace still pins it on both steps", async () => {
    const file = join(dir, "note.md");
    writeFileSync(file, "# Note\nSomething worth keeping.");
    await run([file], { json: true, workspace: BUILDER });
    expect(bodyOf("/capture/structure").workspaceId).toBe(BUILDER);
    expect(bodyOf("/capture/execute").workspaceId).toBe(BUILDER);
    // Bodies only: the third argument is the config the transport reads.
    expect(JSON.stringify(h.hubPost.mock.calls.map((c) => c[1]))).not.toContain(SAVED_WS);
  });
});

describe("--home-map gives each file its own space", () => {
  const map = resolveHomeMapPairs(parseHomeMap("Projects=Builder,Posts=" + CONTENT), [
    { id: BUILDER, name: "Builder" },
    { id: CONTENT, name: "Content OS" },
  ]);

  it("resolves names and ids to the person's spaces", () => {
    expect(map.map((m) => [m.pathSubstring, m.workspaceId])).toEqual([
      ["Projects", BUILDER],
      ["Posts", CONTENT],
    ]);
    expect(() =>
      resolveHomeMapPairs(parseHomeMap("Projects=Nowhere"), [{ id: BUILDER, name: "Builder" }])
    ).toThrow(/Home-map workspace 'Nowhere' not found\. Available: Builder/);
  });

  it("matches the first pair a path contains, case-insensitive", () => {
    expect(homeForPath("5. projects/foo.md", map)?.workspaceId).toBe(BUILDER);
    expect(homeForPath("misc/note.md", map)).toBeUndefined();
  });

  it("sets the item's workspaceId and never rewrites its path", () => {
    const items = [
      { path: "5. Projects/foo.md", content: "a", label: "foo.md" },
      { path: "misc/note.md", content: "b", label: "note.md" },
    ];
    expect(applyHomeMapToBatchItems(items, map)).toEqual([
      { ...items[0], workspaceId: BUILDER },
      items[1],
    ]);
  });

  it("the batch door receives each mapped file with its workspaceId, at its own path", async () => {
    mkdirSync(join(dir, "Projects"));
    writeFileSync(join(dir, "Projects", "a.md"), "Alpha plan.");
    writeFileSync(join(dir, "b.md"), "Loose note.");
    await run([dir], {
      json: true,
      homeMap: "Projects=Builder",
    });
    const body = bodyOf("/import/analyze");
    expect(body).not.toHaveProperty("workspaceId");
    const items = body.items as Array<{ path: string; workspaceId?: string }>;
    const a = items.find((i) => i.path.endsWith("a.md"))!;
    const b = items.find((i) => i.path.endsWith("b.md"))!;
    expect(a.workspaceId).toBe(BUILDER);
    expect(a.path).toBe("Projects/a.md");
    expect(b).not.toHaveProperty("workspaceId");
  });
});

describe("the pod's needs-a-home refusal", () => {
  const said =
    "A key limited to spaces files each item in one of its spaces. 2 items need a home: " +
    "Inbox/idea.md, loose.md. Name a workspace, use --home-map, or give the item a workspaceId.";

  const refusal = (needsAHome?: string[], needsAHomeCount?: number) =>
    new h.HubError("Hub POST /import/analyze failed (HTTP 403)", 403, said, {
      error: said,
      ...(needsAHome ? { needsAHome, needsAHomeCount } : {}),
    });

  it("reads the refusal's list, one line per file, and the three fixes", () => {
    // A comma in a file name stays one file: the list is read, never split.
    expect(needsAHomeLines(refusal(["Inbox/idea.md", "plans, v2.md"], 3))).toEqual([
      "3 items have no space this key may write, so nothing was imported:",
      "  - Inbox/idea.md",
      "  - plans, v2.md",
      "  … and 1 more",
      'Give each a home: --workspace <space>, --home-map "Folder=Space", or an item workspaceId.',
    ]);
  });

  it("is null without the list (an older pod: its sentence prints as is) or for another error", () => {
    expect(needsAHomeLines(refusal())).toBeNull();
    expect(needsAHomeLines(new Error("something else"))).toBeNull();
  });

  it("is printed that way when the batch door refuses", async () => {
    h.state.refuseAnalyze = refusal(["Inbox/idea.md", "loose.md"], 2);
    writeFileSync(join(dir, "a.md"), "A.");
    writeFileSync(join(dir, "b.md"), "B.");
    await run([dir]);
    const out = stdout.join("\n");
    expect(out).toContain("2 items have no space this key may write");
    expect(out).toContain("  - Inbox/idea.md");
  });
});
