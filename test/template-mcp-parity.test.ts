/**
 * The MCP config formats and entry shapes this CLI writes are the ones the
 * pod's leaf allows (`packages/types/src/agent-template/index.ts`), read from
 * the backend checked out beside this repo (CI does). A shape added there and
 * not here fails: a template using it would be read as malformed. Skips, and
 * says so, when the backend is absent. It compares names, not what is written.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_CONFIG_FORMATS, MCP_ENTRY_SHAPES } from "../src/lib/template-mcp.js";

const LEAF = path.join(process.cwd(), "../synap-backend/packages/types/src/agent-template/index.ts");

describe.skipIf(!fs.existsSync(LEAF))("template-mcp mirrors the pod's leaf", () => {
  const list = (name: string) => {
    const body = new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const`).exec(fs.readFileSync(LEAF, "utf8"))?.[1];
    return [...(body ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };
  it.each([
    ["MCP_CONFIG_FORMATS", MCP_CONFIG_FORMATS],
    ["MCP_ENTRY_SHAPES", MCP_ENTRY_SHAPES],
  ])("%s", (name, ours) => {
    expect(list(name).length).toBeGreaterThan(1);
    expect([...ours].sort()).toEqual(list(name).sort());
  });
});
