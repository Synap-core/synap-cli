/**
 * The library write door, as the recorder's sender calls it. ONE place: when
 * the backend's contract moves, this file is the one edit.
 *
 * Contract (backend#1559, lane L2): the pod's MCP door `synap_run_capability`
 * over `/mcp`, through the CLI's one MCP client (`lib/mcp-call.ts`). The Hub
 * REST `POST /capabilities/execute` is refused for a computer key (it needs a
 * `capability.run` grant, which the AI-style grant lacks by design, decision
 * 3A); the MCP door is a write door those keys may use.
 *
 *   add:    synap_run_capability {verbId: "library.add",
 *             parameters: {library, path, meta}, idempotencyKey}
 *           `path` is relative to `<location>/_incoming/` (the device copied
 *           the bytes there first: bytes never pass through the pod).
 *   poll:   synap_run_capability {verbId: "library.add_status",
 *             parameters: {library, hostJobId}}
 *
 * Answers (the tool's text is JSON):
 *   {kind:"run", result:{added:true, row, already?}}   indexed (already: the
 *                                                      same bytes were there)
 *   {kind:"run", result:{added:false, hostJobId}}      still running: poll
 *   {kind:"proposed", proposalId, reviewUrl}           the person decides
 *   {error, errorClass}                                a refusal (VerbRefusal)
 *                                                      with its retry class
 *   {kind:"deny"|"not_found", …}                       not allowed / unknown
 *
 * An answer in any other shape THROWS: the sender then keeps the clip and
 * retries; it never reads an unknown answer as "added" (decision D7: the
 * device copy is deleted only once the pod confirms the row).
 */

import { writeGovernance } from "../capture-lane.js";
import { createMcpClient, type McpCallClient, type McpToolResult } from "../mcp-call.js";
import type { HubConfig } from "../hub-client.js";

export type AddOutcome =
  /** The library holds the clip (`duplicate`: it held the same bytes already). */
  | { kind: "added"; row: Record<string, unknown>; duplicate?: true }
  | { kind: "running"; hostJobId: string }
  | { kind: "proposed"; proposalId: string; reviewUrl?: string }
  | { kind: "refused"; reason: string };

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Retry classes a later pass may fix by itself (a provider blip, a computer
 * offline or busy, a stale plan): retried after a backoff. Every other class
 * (permission, validation, a missing target or connection…) needs a person:
 * the clip is kept as refused until `synap record send --retry`.
 */
export const RETRYABLE_CLASSES = new Set(["transient", "provider", "conflict", "unknown"]);

/** Read one `library.add` / `library.add_status` result (the verb's own reply). */
export function classifyAddAnswer(res: unknown): AddOutcome {
  if (!isObject(res)) {
    throw new Error(`the library door answered ${JSON.stringify(res)?.slice(0, 200)}, not an object`);
  }
  if (writeGovernance(res) === "proposed") {
    const proposalId = str(res.proposalId);
    if (!proposalId) throw new Error("the library door answered 'proposed' without a proposalId");
    return { kind: "proposed", proposalId, ...(str(res.reviewUrl) ? { reviewUrl: str(res.reviewUrl) } : {}) };
  }
  if (res.added === true) {
    if (!isObject(res.row)) throw new Error("the library door said added without the row it indexed");
    return { kind: "added", row: res.row, ...(res.already === true ? { duplicate: true as const } : {}) };
  }
  const hostJobId = str(res.hostJobId);
  if (hostJobId) return { kind: "running", hostJobId };
  if (res.added === false && isObject(res.row)) return { kind: "added", row: res.row, duplicate: true };
  if (res.added === false) {
    return { kind: "refused", reason: str(res.reason) ?? str(res.message) ?? "the library refused it without a reason" };
  }
  throw new Error(`the library door answered in a shape this CLI does not know: ${JSON.stringify(res).slice(0, 300)}`);
}

/** Read one `synap_run_capability` tool result around a library verb. */
export function classifyRunCapability(tool: McpToolResult): AddOutcome {
  if (tool.isError) throw new Error(`synap_run_capability failed: ${tool.text.slice(0, 300)}`);
  let d: unknown;
  try {
    d = JSON.parse(tool.text);
  } catch {
    throw new Error(`synap_run_capability answered something that is not JSON: ${tool.text.slice(0, 200)}`);
  }
  if (!isObject(d)) throw new Error(`synap_run_capability answered ${tool.text.slice(0, 200)}`);
  if (d.kind === "run") return classifyAddAnswer(d.result);
  if (d.kind === "proposed") return classifyAddAnswer({ ...d, status: "proposed" });
  if (d.kind === "deny") {
    return { kind: "refused", reason: `${str(d.reason) ?? "not allowed"}${str(d.reasonCode) ? ` (${str(d.reasonCode)})` : ""}` };
  }
  if (d.kind === "not_found") return { kind: "refused", reason: str(d.message) ?? "library.add is not on this pod" };
  if (typeof d.error === "string") {
    const errorClass = str(d.errorClass) ?? "unknown";
    const reason = `${d.error} (${errorClass})`;
    // A class a later pass may fix: THROW, so the sender retries after a backoff.
    if (RETRYABLE_CLASSES.has(errorClass)) throw new Error(reason);
    return { kind: "refused", reason };
  }
  throw new Error(`synap_run_capability answered in a shape this CLI does not know: ${tool.text.slice(0, 300)}`);
}

export interface LibraryDoor {
  add(path: string, meta: Record<string, unknown>, idempotencyKey: string): Promise<AddOutcome>;
  status(hostJobId: string): Promise<AddOutcome>;
}

/** The two calls, on one MCP client (tests pass their own). */
export function libraryDoor(mcp: McpCallClient, libraryId: string): LibraryDoor {
  return {
    add: async (path, meta, idempotencyKey) =>
      classifyRunCapability(
        await mcp.call("synap_run_capability", {
          verbId: "library.add",
          parameters: { library: libraryId, path, meta },
          // A retried call (a network cut after the pod filed it) resolves to
          // the same run or proposal, never a second one.
          idempotencyKey,
        })
      ),
    status: async (hostJobId) =>
      classifyRunCapability(
        await mcp.call("synap_run_capability", {
          verbId: "library.add_status",
          parameters: { library: libraryId, hostJobId },
        })
      ),
  };
}

/** The pod's `/mcp` door for this key. */
export function podMcp(cfg: Pick<HubConfig, "podUrl" | "apiKey">): McpCallClient {
  return createMcpClient({ url: `${cfg.podUrl.replace(/\/+$/, "")}/mcp`, apiKey: cfg.apiKey, clientName: "synap-recorder", timeoutMs: 60_000 });
}
