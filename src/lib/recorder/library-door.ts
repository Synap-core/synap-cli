/**
 * The library write door, as the recorder's sender calls it. ONE place: when
 * the backend's contract moves (lane L2, branch feat/library-add-door, not yet
 * merged on 3 Dec 2026), this file is the one edit.
 *
 * Contract (L2):
 *   POST /api/hub/libraries/:id/items   { path, meta?, hostJobId? }   (write scope)
 *     `path` is relative to `<location>/_incoming/` (the device copied the
 *     bytes there first: bytes never pass through the pod).
 *   → { added: true, row }                       the library indexed it
 *   → { added: false, reason }                   refused, and why
 *   → { added: false, hostJobId } / { hostJobId } still running after 10 s
 *   → { status: "proposed", proposalId, … }      governed: the person decides
 *   GET  /api/hub/libraries/:id/items/:hostJobId  the same answers, for a run
 *
 * An answer in any other shape THROWS: the sender then keeps the clip and
 * retries; it never reads an unknown answer as "added" (decision D7: the
 * device copy is deleted only once the pod confirms the row).
 */

import { hubGet, hubPost, type HubConfig } from "../hub-client.js";
import { writeGovernance } from "../capture-lane.js";

export type AddOutcome =
  | { kind: "added"; row: Record<string, unknown> }
  | { kind: "running"; hostJobId: string }
  | { kind: "proposed"; proposalId: string; reviewUrl?: string }
  | { kind: "refused"; reason: string };

export interface LibraryAddBody {
  path: string;
  meta?: Record<string, unknown>;
  hostJobId?: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Read one answer of the door. Throws on a shape it does not know. */
export function classifyAddAnswer(res: unknown): AddOutcome {
  if (!res || typeof res !== "object" || Array.isArray(res)) {
    throw new Error(`the library door answered ${JSON.stringify(res)?.slice(0, 200)}, not an object`);
  }
  const r = res as Record<string, unknown>;
  if (writeGovernance(r) === "proposed") {
    const proposalId = str(r.proposalId);
    if (!proposalId) throw new Error("the library door answered 'proposed' without a proposalId");
    return { kind: "proposed", proposalId, ...(str(r.reviewUrl) ? { reviewUrl: str(r.reviewUrl) } : {}) };
  }
  if (r.added === true) {
    const row = r.row;
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("the library door said added without the row it indexed");
    }
    return { kind: "added", row: row as Record<string, unknown> };
  }
  const hostJobId = str(r.hostJobId);
  if (hostJobId) return { kind: "running", hostJobId };
  if (r.added === false) {
    return { kind: "refused", reason: str(r.reason) ?? str(r.message) ?? "the library refused it without a reason" };
  }
  throw new Error(`the library door answered in a shape this CLI does not know: ${JSON.stringify(r).slice(0, 300)}`);
}

export async function addToLibrary(cfg: HubConfig, libraryId: string, body: LibraryAddBody): Promise<AddOutcome> {
  // The door waits up to 10 s for the computer's recipe before answering
  // with a hostJobId; 30 s leaves room for the network.
  const res = await hubPost(`/libraries/${encodeURIComponent(libraryId)}/items`, body, cfg, 30_000);
  return classifyAddAnswer(res);
}

export async function pollLibraryAdd(cfg: HubConfig, libraryId: string, hostJobId: string): Promise<AddOutcome> {
  const res = await hubGet(
    `/libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(hostJobId)}`,
    {},
    cfg,
    30_000
  );
  return classifyAddAnswer(res);
}
