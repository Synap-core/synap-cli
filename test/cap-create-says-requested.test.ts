/**
 * `synap cap create` from a key that asks first: the pod answers 200 with each
 * part "proposed", and the command used to say "Created" and offer to enable
 * what did not exist yet. It says "Requested", names each request, and counts
 * as created only what is.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pod = vi.hoisted(() => ({ answer: {} as Record<string, unknown> }));

vi.mock("../src/lib/hub-client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/hub-client.js")>();
  return {
    ...real,
    resolveHubConfig: vi.fn(async () => ({ podUrl: "https://pod.test", apiKey: "k", workspaceId: "ws-1" })),
    hubPost: vi.fn(async (path: string) => {
      if (path === "/capabilities/apply") return pod.answer;
      throw new Error(`unexpected POST ${path}`);
    }),
  };
});

const { capabilityCreate } = await import("../src/commands/capability.js");

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cap-create-"));
  file = join(dir, "pack.json");
  writeFileSync(file, JSON.stringify({ key: "pack", name: "My pack", tools: [], skills: [] }));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function output(answer: Record<string, unknown>): Promise<string> {
  pod.answer = answer;
  const lines: string[] = [];
  const keep = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
  await capabilityCreate(file, {});
  // eslint-disable-next-line no-control-regex
  return lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}

describe("synap cap create", () => {
  it("says Requested when every part waits for approval", async () => {
    const out = await output({
      created: { tools: [{ status: "proposed" }], skills: [{ status: "proposed" }] },
      proposals: ["p-1", "p-2"],
    });
    expect(out).toContain("Requested My pack — 1 tool, 1 skill");
    expect(out).toContain("2 parts wait for approval");
    expect(out).toContain("synap open proposal p-1");
    expect(out).toContain("synap open proposal p-2");
    expect(out).not.toContain("Created");
    expect(out).not.toContain("synap cap enable");
  });

  it("counts as created only the parts that exist", async () => {
    const out = await output({
      created: { tools: [{ status: "created" }], skills: [{ status: "created" }, { status: "proposed" }] },
      proposals: ["p-1"],
    });
    expect(out).toContain("Created My pack — 1 tool, 1 skill.");
    expect(out).toContain("1 part waits for approval");
    expect(out).toContain('synap cap enable "My pack"');
  });

  it("says Created, and no approval, when everything was made", async () => {
    const out = await output({
      created: { tools: [{ status: "created" }], skills: [] },
      proposals: [],
    });
    expect(out).toContain("Created My pack — 1 tool, 0 skills.");
    expect(out).not.toContain("approval");
  });
});
