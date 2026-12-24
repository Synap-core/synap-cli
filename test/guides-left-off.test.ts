/**
 * After an install through any command, the CLI says which guides came with it
 * and are off: the pod's own sentence (`guidesOff`), apart from "not
 * finished", with nothing that offers to turn them on; `--json` carries the
 * field as it is; a pod that does not send it: nothing.
 *
 * Driven through the REAL update door and `hubPost` (a stubbed fetch is the
 * pod). That every other install says it too is read off the source: the set
 * of installing calls is derived, so a new one joins by existing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { applyUpdateThroughDoor } from "../src/commands/market.js";
import { guidesOffLines, readGuidesOff } from "../src/lib/guides-off.js";
import type { HubConfig } from "../src/lib/hub-client.js";

const POD = "https://pod.example.com";
const cfg: HubConfig = { podUrl: POD, apiKey: "k", userId: "cli" };
const theirs = {
  count: 1,
  guides: [{ id: "g1", name: "Greet members", url: "/open/skill/g1" }],
  forOthers: null,
  message:
    '1 guide came with this and is off: read it and turn it on. "Greet members": /open/skill/g1',
};
const others = {
  count: 2,
  guides: [],
  forOthers: "2 guides came with this and are off: a pod admin can turn them on.",
  message: "2 guides came with this and are off: a pod admin can turn them on.",
};

function podAnswers(body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
    )
  );
}
function capture(): string[] {
  const lines: string[] = [];
  for (const m of ["log", "error", "warn", "info"] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  return lines;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const update = (json: boolean) =>
  applyUpdateThroughDoor({ slug: "club-kit", kind: "workspace", latestVersion: "2" }, cfg, { json }, 5_000);

describe("what the person reads", () => {
  it("the pod's sentence, each guide's link opened on this pod, and still a finished update", async () => {
    podAnswers({ status: "applied", receipt: null, guidesOff: [theirs] });
    const out = capture();
    const r = await update(false);
    const said = out.join("\n");
    expect(said).toContain("1 guide came with this and is off: read it and turn it on.");
    expect(said).toContain(`"Greet members": ${POD}/open/skill/g1`);
    expect(said).not.toMatch(/not finished/);
    expect(said).not.toMatch(/synap (cap|skill)/);
    expect(r).toMatchObject({ status: "updated", warnings: [] });
  });

  it("who can turn them on, when this person may not", () => {
    expect(guidesOffLines({ guidesOff: others }, POD)).toEqual([others.message]);
  });

  it("one line for the same sentence from several spaces", () => {
    expect(guidesOffLines({ guidesOff: [others, others] }, POD)).toHaveLength(1);
  });

  it("a full link stays as the pod wrote it, and no control character passes", () => {
    const message = `1 guide came. "A\u001b[31mB": https://other.example/open/skill/g1`;
    expect(guidesOffLines({ guidesOff: { message } }, POD)).toEqual([
      '1 guide came. "A [31mB": https://other.example/open/skill/g1',
    ]);
  });

  it("an older pod, or none off: nothing", async () => {
    podAnswers({ status: "applied", receipt: null });
    const out = capture();
    const r = await update(false);
    expect(out.join("\n")).not.toMatch(/guide/);
    expect(r).not.toHaveProperty("guidesOff");
    for (const res of [null, {}, { guidesOff: null }, { guidesOff: [] }, { guidesOff: "x" }])
      expect(readGuidesOff(res)).toEqual([]);
  });
});

describe("--json", () => {
  it("carries the field as the pod sent it, and prints no sentence", async () => {
    podAnswers({ status: "applied", receipt: null, guidesOff: [theirs] });
    const out = capture();
    expect((await update(true)).guidesOff).toEqual([theirs]);
    expect(out).toEqual([]);
  });
});

describe("every command that installs says it", () => {
  const DIR = new URL("../src/commands/", import.meta.url);
  const INSTALLS =
    /hubPost\(\s*(?:"\/(?:packages\/apply|capabilities\/apply|pod\/adopt)"|`\/package-updates\/\$\{[^}]*\}\/apply`)|verbId: "market\.install"/g;
  const counts = readdirSync(DIR)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => {
      const src = readFileSync(new URL(f, DIR), "utf8");
      return {
        file: f,
        installs: [...src.matchAll(INSTALLS)].length,
        says: [...src.matchAll(/^\s*(?:if \(!opts\.json\) )?sayGuidesOff\(/gm)].length,
      };
    })
    .filter((c) => c.installs > 0);

  it("sees the installs there are", () => {
    expect(counts.reduce((n, c) => n + c.installs, 0)).toBeGreaterThanOrEqual(10);
  });

  it("each of them", () => {
    expect(counts.filter((c) => c.says < c.installs)).toEqual([]);
  });
});
