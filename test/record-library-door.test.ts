/**
 * The recorder's ONE client of the library write door (backend#1559):
 * `synap_run_capability` over the pod's /mcp, read from its real answer
 * shapes. What each case rules out: a re-add of the same bytes read as a
 * refusal; a running job read as done; a proposal read as added; a refusal
 * the next pass may fix (provider, conflict) given up; a refusal only a
 * person can fix (permission, validation) retried every minute; an unknown
 * shape read as success.
 */
import { describe, expect, it } from "vitest";
import { classifyRunCapability, libraryDoor } from "../src/lib/recorder/library-door.js";
import type { McpCallClient, McpToolResult } from "../src/lib/mcp-call.js";

const LIB = "580a6bf5-be53-42cd-8409-eb86771c866e";
const ROW = { key: "a".repeat(64), title: "Mail: Inbox", values: { sha256: "a".repeat(64) }, location: { path: "devbox:/data/screen-library/clips/x.mp4" } };
const library = { id: LIB, title: "Screen library", storage: "computer", itemCount: 3, indexedAt: null };
const tool = (body: unknown, isError = false): McpToolResult => ({ isError, text: typeof body === "string" ? body : JSON.stringify(body) });

describe("synap_run_capability answers", () => {
  it("a run that indexed the clip, or found the same bytes already there, is a row", () => {
    expect(classifyRunCapability(tool({ kind: "run", skillId: "s", result: { added: true, library, row: ROW, hostJobId: "j" }, ackState: "applied" }))).toEqual({ kind: "added", row: ROW });
    expect(classifyRunCapability(tool({ kind: "run", skillId: "s", result: { added: true, already: true, library, row: ROW }, ackState: "duplicate-ignored" }))).toEqual({
      kind: "added",
      row: ROW,
      duplicate: true,
    });
  });

  it("still running is a host job to poll; a proposal is the person's", () => {
    expect(classifyRunCapability(tool({ kind: "run", result: { added: false, library, reason: "still running", hostJobId: "job-1" } }))).toEqual({ kind: "running", hostJobId: "job-1" });
    expect(classifyRunCapability(tool({ kind: "proposed", proposalId: "p-1", reviewUrl: "https://pod/open/p-1", ackState: "proposed" }))).toEqual({
      kind: "proposed",
      proposalId: "p-1",
      reviewUrl: "https://pod/open/p-1",
    });
  });

  it("a refusal a later pass may fix throws (retried after a backoff); one only a person can fix is refused", () => {
    expect(() => classifyRunCapability(tool({ error: "the computer is busy", errorClass: "conflict" }))).toThrow(/busy \(conflict\)/);
    expect(() => classifyRunCapability(tool({ error: "screenlib failed", errorClass: "provider" }))).toThrow(/provider/);
    expect(() => classifyRunCapability(tool({ error: "no class said" }))).toThrow(/unknown/);
    expect(classifyRunCapability(tool({ error: "you cannot edit this library", errorClass: "permission" }))).toEqual({
      kind: "refused",
      reason: "you cannot edit this library (permission)",
    });
    expect(classifyRunCapability(tool({ error: "path leaves _incoming", errorClass: "validation" }))).toMatchObject({ kind: "refused" });
    expect(classifyRunCapability(tool({ kind: "deny", reason: "Never for this AI", reasonCode: "DENIED_BY_RULE" }))).toEqual({
      kind: "refused",
      reason: "Never for this AI (DENIED_BY_RULE)",
    });
    expect(classifyRunCapability(tool({ kind: "not_found", message: "no verb library.add" }))).toMatchObject({ kind: "refused" });
  });

  it("a tool error, a reply that is not JSON, or an unknown shape throws: never a send", () => {
    expect(() => classifyRunCapability(tool("Missing scope mcp.write", true))).toThrow(/synap_run_capability failed: Missing scope/);
    // A tool error whose text happens to look like a success is still an error.
    expect(() => classifyRunCapability(tool({ kind: "run", result: { added: true, row: ROW } }, true))).toThrow(/failed/);
    expect(() => classifyRunCapability(tool("not json"))).toThrow(/not JSON/);
    expect(() => classifyRunCapability(tool({ kind: "run", result: { ok: true } }))).toThrow(/does not know/);
    expect(() => classifyRunCapability(tool({ kind: "run", result: { added: true } }))).toThrow(/without the row/);
    expect(() => classifyRunCapability(tool({ something: 1 }))).toThrow(/does not know/);
  });
});

describe("the calls the sender makes", () => {
  it("adds with library, path, meta and an idempotency key, and polls library.add_status", async () => {
    const sent: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const answers = [
      tool({ kind: "run", result: { added: false, library, hostJobId: "job-1", reason: "still running" } }),
      tool({ kind: "run", result: { added: true, library, row: ROW } }),
    ];
    const mcp: McpCallClient = {
      call: async (t, args = {}) => {
        sent.push({ tool: t, args });
        return answers.shift()!;
      },
    };
    const door = libraryDoor(mcp, LIB);
    expect(await door.add("clip.mp4", { app: "Mail", sha256: "a".repeat(64) }, "synap-record:aaa:add:0")).toEqual({ kind: "running", hostJobId: "job-1" });
    expect(await door.status("job-1")).toEqual({ kind: "added", row: ROW });
    expect(sent).toEqual([
      {
        tool: "synap_run_capability",
        args: {
          verbId: "library.add",
          parameters: { library: LIB, path: "clip.mp4", meta: { app: "Mail", sha256: "a".repeat(64) } },
          idempotencyKey: "synap-record:aaa:add:0",
        },
      },
      { tool: "synap_run_capability", args: { verbId: "library.add_status", parameters: { library: LIB, hostJobId: "job-1" } } },
    ]);
  });
});
