/**
 * L10 — connecting a second pod must not erase the first.
 *
 * Bug 1: agent context was one file per agent TYPE, so pod B overwrote pod A.
 * Bug 2: Codex's single `<!-- synap-skill -->` marker (and the single
 * `[mcp_servers.synap]` table) let the first pod block / replace every other.
 * Not covered (routing design is the founder's call): which pod a session uses.
 */
import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writePodContext, podContextKey } from "../src/lib/pod-context.js";
import { mergeCodexMcpConfig, mergeCodexInstructions } from "../src/lib/targets.js";

const A = "https://pod.alpha.synap.live";
const B = "https://pod.beta.synap.live";
const ctx = (pod: string) => `# Synap Agent Context — codex\n\nPod: ${pod}\n\nrules for ${pod}\n`;
const dir = () => path.join(os.homedir(), ".synap", "contexts");

beforeEach(() => fs.rmSync(path.join(os.homedir(), ".synap"), { recursive: true, force: true }));

describe("agent context per pod", () => {
  it("pod B does not erase pod A; the aggregate names both", () => {
    writePodContext("codex", A, ctx(A));
    const { aggregate } = writePodContext("codex", B, ctx(B));

    expect(fs.readFileSync(path.join(dir(), "codex", `${podContextKey(A)}.md`), "utf8")).toBe(ctx(A));
    expect(fs.readFileSync(path.join(dir(), "codex", `${podContextKey(B)}.md`), "utf8")).toBe(ctx(B));
    const onDisk = fs.readFileSync(path.join(dir(), "codex.md"), "utf8");
    expect(onDisk).toBe(aggregate);
    expect(onDisk).toContain(`- ${A}`);
    expect(onDisk).toContain(`- ${B}`);
    expect(onDisk).toContain(`rules for ${A}`);
    expect(onDisk).toContain(`rules for ${B}`);
  });

  it("negative control: a single pod is written verbatim; reconnecting replaces only itself", () => {
    expect(writePodContext("codex", A, ctx(A)).aggregate).toBe(ctx(A));
    writePodContext("codex", B, ctx(B));
    const { aggregate } = writePodContext("codex", A, ctx(A) + "v2\n");
    expect(aggregate).toContain("v2");
    expect(aggregate).toContain(`rules for ${B}`);
    expect(aggregate.match(new RegExp(`^Pod: ${A}$`, "gm"))).toHaveLength(1);
  });

  it("upgrade: the old single file's pod survives the first write of a second pod", () => {
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), "codex.md"), ctx(A));
    const { aggregate } = writePodContext("codex", B, ctx(B));

    expect(aggregate).toContain(`rules for ${A}`);
    expect(aggregate).toContain(`rules for ${B}`);
    expect(fs.readFileSync(path.join(dir(), "codex", `${podContextKey(A)}.md`), "utf8")).toBe(ctx(A));
    expect(fs.readFileSync(path.join(dir(), "codex.md.legacy"), "utf8")).toBe(ctx(A));
  });

  it("upgrade is idempotent: a later write neither duplicates nor resurrects the old file", () => {
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), "codex.md"), ctx(A));
    writePodContext("codex", B, ctx(B));
    const { aggregate } = writePodContext("codex", B, ctx(B) + "v2\n");
    expect(aggregate.match(new RegExp(`^Pod: ${A}$`, "gm"))).toHaveLength(1);
    expect(aggregate).toContain("v2");
    expect(fs.readFileSync(path.join(dir(), "codex.md.legacy"), "utf8")).toBe(ctx(A));
  });

  it("upgrade: an old file naming no pod is kept as a backup, not guessed", () => {
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), "codex.md"), "old text without a pod line\n");
    writePodContext("codex", B, ctx(B));
    expect(fs.readFileSync(path.join(dir(), "codex.md.legacy"), "utf8")).toBe("old text without a pod line\n");
    expect(fs.readdirSync(path.join(dir(), "codex"))).toEqual([`${podContextKey(B)}.md`]);
  });

  it("different agent types never share a file", () => {
    writePodContext("codex", A, ctx(A));
    writePodContext("claude-code", B, ctx(B));
    expect(fs.readFileSync(path.join(dir(), "codex.md"), "utf8")).not.toContain(B);
  });
});

describe("codex config holds several pods", () => {
  it("config.toml: pod B gets its own server and A's survives", () => {
    const a = mergeCodexMcpConfig("", A, `${A}/mcp`, "keyA");
    const both = mergeCodexMcpConfig(a, B, `${B}/mcp`, "keyB");
    expect(both).toContain("[mcp_servers.synap]");
    expect(both).toContain("[mcp_servers.synap-beta]");
    expect(both).toContain(`url = "${A}/mcp"`);
    expect(both).toContain("keyA");
    expect(both).toContain("keyB");
  });

  it("config.toml negative control: reconnecting a pod replaces its own block, no duplicates", () => {
    let t = mergeCodexMcpConfig("", A, `${A}/mcp`, "keyA");
    t = mergeCodexMcpConfig(t, B, `${B}/mcp`, "keyB");
    t = mergeCodexMcpConfig(t, A, `${A}/mcp`, "keyA2");
    t = mergeCodexMcpConfig(t, B, `${B}/mcp`, "keyB2");
    expect(t.match(/\[mcp_servers\.synap\]/g)).toHaveLength(1);
    expect(t.match(/\[mcp_servers\.synap-beta\]/g)).toHaveLength(1);
    expect(t).toContain("keyA2");
    expect(t).toContain("keyB2");
    expect(t).not.toContain('"Bearer keyA"');
    expect(t).not.toContain('"Bearer keyB"');
  });

  it("config.toml keeps unrelated user tables", () => {
    const t = mergeCodexMcpConfig('model = "x"\n\n[mcp_servers.other]\nurl = "u"\n', A, `${A}/mcp`, "k");
    expect(t).toContain('model = "x"');
    expect(t).toContain("[mcp_servers.other]");
  });

  it("instructions.md: a second pod is written, not blocked by the first", () => {
    const a = mergeCodexInstructions("", A);
    const both = mergeCodexInstructions(a, B, "ws-1");
    expect(both).toContain(`Pod: ${A}`);
    expect(both).toContain(`Pod: ${B}`);
    expect(both).toContain("Default workspace: ws-1");
  });

  it("instructions.md negative control: same pod twice is idempotent; legacy marker blocks only its own pod", () => {
    const a = mergeCodexInstructions("", A);
    expect(mergeCodexInstructions(a, A)).toBe(a);
    const legacy = `<!-- synap-skill -->\n## Synap pod access\nPod: ${A}\n`;
    expect(mergeCodexInstructions(legacy, A)).toBe(legacy);
    expect(mergeCodexInstructions(legacy, B)).toContain(`Pod: ${B}`);
  });
});
