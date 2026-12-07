/**
 * The library write door, as the recorder's sender calls it. ONE place: when
 * the backend's contract moves, this file is the one edit.
 *
 * Contract (backend#1559, relay backend#1680): the pod's MCP doors over
 * `/mcp`, through the CLI's one MCP client (`lib/mcp-call.ts`). The Hub
 * REST `POST /capabilities/execute` is refused for a computer key (it needs a
 * `capability.run` grant, which the AI-style grant lacks by design, decision
 * 3A); the MCP door is a write door those keys may use.
 *
 * The bytes travel THROUGH THE POD (founder decision 0cdd4dff): no computer
 * reaches another. The clip is stored as a pod file, then the library's
 * computer downloads it and its engine files it; the pod deletes its copy
 * once the engine confirmed the row (`temporary: true`).
 *
 *   upload: synap_request_upload {filename, mimeType, size, workspaceId?}
 *             → {uploadUrl, headers, uploadToken}; PUT the bytes there;
 *           synap_store_file {uploadToken, title}
 *             → {status: "created", fileEntityId} | {status: "proposed", proposalId}
 *   add:    synap_run_capability {verbId: "library.add",
 *             parameters: {library, source: {fileId, temporary: true}, meta},
 *             idempotencyKey}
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

import fs from "node:fs";
import { Readable } from "node:stream";
import { writeGovernance } from "../capture-lane.js";
import { createMcpClient, type McpCallClient, type McpToolResult } from "../mcp-call.js";
import type { HubConfig } from "../hub-client.js";

/** The pod's cap on one video file (the presigned lane's per-mime cap, `maxUploadBytesForMime`). */
export const CLIP_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;

export type AddOutcome =
  /** The library holds the clip (`duplicate`: it held the same bytes already). */
  | { kind: "added"; row: Record<string, unknown>; duplicate?: true }
  | { kind: "running"; hostJobId: string }
  | { kind: "proposed"; proposalId: string; reviewUrl?: string }
  /** A person must act: a refusal the next pass cannot fix (permission, validation). */
  | { kind: "refused"; reason: string }
  /**
   * The SYSTEM is not ready (the tool needs an update: `target_missing`, such
   * as an add recipe that takes no pod file yet). The clip waits, says why,
   * and is tried again later; never expired, never a person's refusal.
   */
  | { kind: "held"; reason: string };

/** Retry classes that mean the system is not ready yet (the tool or the pod must be updated): the clip waits. */
export const HELD_CLASSES = new Set(["target_missing"]);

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
    if (HELD_CLASSES.has(errorClass)) return { kind: "held", reason };
    return { kind: "refused", reason };
  }
  throw new Error(`synap_run_capability answered in a shape this CLI does not know: ${tool.text.slice(0, 300)}`);
}

export interface LibraryDoor {
  /** Add the pod file `fileId` (a TEMPORARY copy of the clip: the pod deletes it once the engine confirmed the row). */
  add(fileId: string, meta: Record<string, unknown>, idempotencyKey: string): Promise<AddOutcome>;
  status(hostJobId: string): Promise<AddOutcome>;
}

/** The two calls, on one MCP client (tests pass their own). */
export function libraryDoor(mcp: McpCallClient, libraryId: string): LibraryDoor {
  return {
    add: async (fileId, meta, idempotencyKey) =>
      classifyRunCapability(
        await mcp.call("synap_run_capability", {
          verbId: "library.add",
          parameters: { library: libraryId, source: { fileId, temporary: true }, meta },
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

// ─── the clip as a pod file ──────────────────────────────────────────────────

export type UploadOutcome =
  | { kind: "stored"; fileId: string }
  | { kind: "proposed"; proposalId: string; reviewUrl?: string }
  /** Not sent, and kept: too big for the pod, or nowhere to store it (said why; tried again later, never expired). */
  | { kind: "held"; reason: string };

/**
 * An upload whose bytes were PUT and whose store was asked: its token and its
 * title (unique: a nonce), kept by the sender until the store's answer is
 * read, so a reply lost on the way is found again instead of uploading twice.
 */
export interface PendingUpload {
  uploadToken: string;
  title: string;
}

/** A tool answer as a JSON object, or a throw (an MCP error, a reply that is not JSON): the clip is kept and retried. */
function toolJson(tool: McpToolResult, what: string): Record<string, unknown> {
  if (tool.isError) throw new Error(`${what} failed: ${tool.text.slice(0, 300)}`);
  let d: unknown;
  try {
    d = JSON.parse(tool.text);
  } catch {
    throw new Error(`${what} answered something that is not JSON: ${tool.text.slice(0, 200)}`);
  }
  if (!isObject(d)) throw new Error(`${what} answered ${tool.text.slice(0, 200)}`);
  if (typeof d.error === "string") throw new Error(`${what}: ${d.error}`);
  return d;
}

/** `synap_store_file`'s answer: the file's id, or the proposal the person decides. Anything else THROWS. */
export function classifyStoreAnswer(d: Record<string, unknown>): UploadOutcome {
  if (d.status === "proposed" || writeGovernance(d) === "proposed") {
    const proposalId = str(d.proposalId);
    if (!proposalId) throw new Error("the file door answered 'proposed' without a proposalId");
    return { kind: "proposed", proposalId, ...(str(d.reviewUrl) ? { reviewUrl: str(d.reviewUrl) } : {}) };
  }
  const fileId = str(d.fileEntityId);
  if (d.status === "created" && fileId) return { kind: "stored", fileId };
  throw new Error(`the file door answered in a shape this CLI does not know: ${JSON.stringify(d).slice(0, 300)}`);
}

export interface UploadRequest {
  file: string;
  filename: string;
  mimeType: string;
  /** Unique per upload (a nonce in it): how a lost store reply is found again. */
  title: string;
  /** The space the file is stored in: the library's. Required: never the space an agent's focus would pick. */
  workspaceId: string;
}

/**
 * The `file` the pod stored under this exact title, or null when there is
 * none (one live match only: two are not a lookup, they are a question).
 */
export async function findStoredFile(mcp: McpCallClient, title: string): Promise<string | null> {
  const d = toolJson(
    await mcp.call("synap_get_entities", { profileSlug: "file", filters: [{ field: "title", operator: "equals", value: title }], limit: 2 }),
    "synap_get_entities"
  );
  const rows = Array.isArray(d.entities) ? (d.entities as Array<Record<string, unknown>>) : null;
  if (!rows) throw new Error("synap_get_entities answered without entities");
  const hits = rows.filter((r) => r.title === title && typeof r.id === "string");
  return hits.length === 1 ? (hits[0]!.id as string) : null;
}

/**
 * Store one clip as a pod file through the large-file lane: ask for a signed
 * PUT, stream the bytes straight to storage (never the whole clip in memory),
 * then finalize. A clip over the pod's cap is refused here, before any byte
 * moves.
 */
const storeUpload = async (mcp: McpCallClient, p: PendingUpload) =>
  classifyStoreAnswer(toolJson(await mcp.call("synap_store_file", { uploadToken: p.uploadToken, title: p.title }), "synap_store_file"));

/**
 * An upload whose store reply was never read (a pass cut short): the store is
 * asked again (the pod resumes the same document when its entity was never
 * made), then, when it was (the pod answers 409 ALREADY_FINALIZED, with no
 * id), the file is looked up by its unique title. Null when neither finds it:
 * the bytes go again. Lookup by the token itself: no door answers it.
 */
export async function resumeUpload(mcp: McpCallClient, pending: PendingUpload): Promise<UploadOutcome | null> {
  try {
    return await storeUpload(mcp, pending);
  } catch {
    const found = await findStoredFile(mcp, pending.title);
    return found ? { kind: "stored", fileId: found } : null;
  }
}

export async function uploadClip(
  mcp: McpCallClient,
  req: UploadRequest,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
  /** Called once the bytes are PUT, before the store is asked: the caller keeps it (`resumeUpload`). */
  remember?: (p: PendingUpload) => void
): Promise<UploadOutcome> {
  const size = fs.statSync(req.file).size;
  if (size === 0) throw new Error(`${req.file} is empty`);
  if (size > CLIP_UPLOAD_MAX_BYTES) {
    return { kind: "held", reason: `the clip is ${Math.round(size / 1e6)} MB: the pod takes a video of at most ${CLIP_UPLOAD_MAX_BYTES / (1024 * 1024)} MB, so it stays on this Mac (lower segment.maxMinutes or the video size for the next ones)` };
  }
  const ticket = toolJson(
    await mcp.call("synap_request_upload", { filename: req.filename, mimeType: req.mimeType, size, workspaceId: req.workspaceId }),
    "synap_request_upload"
  );
  const uploadUrl = str(ticket.uploadUrl);
  const uploadToken = str(ticket.uploadToken);
  if (!uploadUrl || !uploadToken) throw new Error("synap_request_upload answered without an upload URL and token");
  const headers = isObject(ticket.headers) ? (Object.fromEntries(Object.entries(ticket.headers).map(([k, v]) => [k, String(v)])) as Record<string, string>) : {};
  const put = await fetchImpl(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": req.mimeType, ...headers, "Content-Length": String(size) },
    body: Readable.toWeb(fs.createReadStream(req.file)) as unknown as BodyInit,
    // Node's fetch streams a body only half-duplex.
    ...({ duplex: "half" } as Record<string, unknown>),
    signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!put.ok) {
    // empty-ok: only the error's detail; the HTTP status is thrown either way.
    const detail = await put.text().catch(() => "");
    throw new Error(`the upload to storage answered HTTP ${put.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const pending = { uploadToken, title: req.title };
  remember?.(pending);
  return storeUpload(mcp, pending);
}

/** The pod's `/mcp` door for this key. */
export function podMcp(cfg: Pick<HubConfig, "podUrl" | "apiKey">): McpCallClient {
  return createMcpClient({ url: `${cfg.podUrl.replace(/\/+$/, "")}/mcp`, apiKey: cfg.apiKey, clientName: "synap-recorder", timeoutMs: 60_000 });
}
