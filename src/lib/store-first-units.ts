/**
 * The pod's store-first bulk door, shared by every importer that stores files
 * as entities (Superwhisper recordings, `synap import` files too big for the
 * capture door):
 *
 *   1. `POST /import/unit-uploads` mints up to 100 presigned PUT URLs per call,
 *      and each file is PUT straight to storage (not a hub request, so the
 *      pod's 10 MB request cap does not apply; the per-mime file cap does);
 *   2. ONE `POST /import/enqueue-units` carries the manifest (key, title, body,
 *      properties, upload token) and returns a job id;
 *   3. `GET /import/units-job/<id>` is polled until the job ends; its output
 *      says, per unit key, stored {entityId} | proposed {proposalId} | failed.
 *
 * The job runs on the pod: closing the terminal does not stop it. A pod with
 * no bulk door (404/405) or whose storage cannot presign (501) raises
 * `BulkDoorUnavailable`; each caller decides what to do then.
 */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { log } from "../utils/logger.js";
import { hubGet, hubPost, HubError, type HubConfig } from "./hub-client.js";

/** Files per `POST /import/unit-uploads` (backend IMPORT_UNIT_UPLOADS_MAX). */
export const UPLOAD_BATCH = 100;
/** PUTs to storage in flight at once (storage, not hub requests). */
export const PUT_CONCURRENCY = 4;
/** Stop waiting after this long; the job keeps running on the pod. */
export const JOB_WAIT_MAX_MS = 60 * 60 * 1000;

/** pg-boss states a job never leaves. */
export const JOB_DEAD_STATES = new Set(["failed", "cancelled", "expired"]);

/** The pod has no bulk door, or its storage cannot presign. */
export class BulkDoorUnavailable extends Error {}

export function isDoorMissing(e: unknown): boolean {
  return e instanceof HubError && (e.status === 404 || e.status === 405);
}

export interface UploadTicket {
  uploadUrl: string;
  method: "PUT";
  headers: Record<string, string>;
  uploadToken: string;
}

export interface UnitUploadFile {
  filename: string;
  mimeType: string;
  size: number;
}

/** One unit of an `enqueue-units` manifest (the backend's request schema). */
export interface StoreFirstUnit {
  key: string;
  title: string;
  profileSlug?: string;
  content?: string;
  description?: string;
  properties?: Record<string, unknown>;
  uploadToken?: string;
}

export type UnitOutcome =
  | { status: "stored"; entityId: string; audio: boolean; audioSkippedReason: string | null }
  | { status: "proposed"; proposalId: string | null; audioSkippedReason: string | null }
  | { status: "failed"; error: string };

export interface UnitsJobStatus {
  jobId: string;
  state: string;
  output: {
    total: number;
    stored: number;
    proposed: number;
    failed: number;
    results: Record<string, UnitOutcome>;
  } | null;
}

/** Mint one presigned PUT per file (≤ UPLOAD_BATCH, all or nothing). */
export async function mintUploads(
  files: UnitUploadFile[],
  cfg: HubConfig
): Promise<UploadTicket[]> {
  try {
    const res = (await hubPost("/import/unit-uploads", { files }, cfg, 60_000)) as {
      uploads?: UploadTicket[];
    };
    if (!Array.isArray(res.uploads) || res.uploads.length !== files.length) {
      throw new Error(`unit-uploads returned ${res.uploads?.length ?? 0} tickets for ${files.length} files`);
    }
    return res.uploads;
  } catch (e) {
    if (isDoorMissing(e) || (e instanceof HubError && e.status === 501)) {
      throw new BulkDoorUnavailable((e as Error).message);
    }
    throw e;
  }
}

/** PUT one file to storage (a storage request, not a hub request). */
export async function putFile(ticket: UploadTicket, path: string): Promise<void> {
  const body = readFileSync(path);
  const res = await fetch(ticket.uploadUrl, {
    method: "PUT",
    headers: ticket.headers,
    body,
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    // empty-ok: the upload already failed and is thrown below with its HTTP status; an unreadable body only drops the extra detail
    const text = await res.text().catch(() => "");
    throw new Error(`upload failed (HTTP ${res.status}) ${text.slice(0, 200)}`);
  }
}

/** Enqueue one manifest as one job. A pod without the door → BulkDoorUnavailable. */
export async function enqueueUnits(
  units: StoreFirstUnit[],
  cfg: HubConfig,
  extra: { workspaceId?: string } = {}
): Promise<{ jobId?: string | null }> {
  try {
    return (await hubPost(
      "/import/enqueue-units",
      { source: "cli", ...(extra.workspaceId ? { workspaceId: extra.workspaceId } : {}), units },
      cfg,
      120_000
    )) as { jobId?: string | null };
  } catch (e) {
    if (isDoorMissing(e)) throw new BulkDoorUnavailable((e as Error).message);
    throw e;
  }
}

export async function readUnitsJob(jobId: string, cfg: HubConfig): Promise<UnitsJobStatus> {
  return (await hubGet(`/import/units-job/${jobId}`, {}, cfg)) as UnitsJobStatus;
}

/**
 * Poll a units job until it completes, dies, or `maxWaitMs` passes. Returns
 * the last status read; `timedOut` means it is still running on the pod.
 */
export async function pollUnitsJob(
  jobId: string,
  cfg: HubConfig,
  opts: { intervalMs?: number; maxWaitMs?: number } = {}
): Promise<{ status: UnitsJobStatus; timedOut: boolean }> {
  const interval = opts.intervalMs ?? 10_000;
  const maxWait = opts.maxWaitMs ?? JOB_WAIT_MAX_MS;
  const startedAt = Date.now();
  for (;;) {
    const status = await readUnitsJob(jobId, cfg);
    if (status.state === "completed" || JOB_DEAD_STATES.has(status.state)) {
      return { status, timedOut: false };
    }
    if (Date.now() - startedAt > maxWait) return { status, timedOut: true };
    if (interval > 0) await new Promise((r) => setTimeout(r, interval));
  }
}

// ─── whole files as entities (`synap import`) ────────────────────────────────

const DOOR_UNAVAILABLE =
  "this pod has no store-first upload door (POST /import/unit-uploads), needed for files over the 10 MB request cap: update the pod, then import this file again";

/** A file on disk to store as ONE entity holding it. */
export interface StoreFirstFile {
  /** Shown to the person and used as the result key. */
  label: string;
  absPath: string;
  filename: string;
  mimeType: string;
  size: number;
  /** Optional extra stamp on the entity (e.g. the vault-relative path). */
  properties?: Record<string, unknown>;
}

export type StoreFirstFileResult =
  /** `fileSkippedReason`: the entity exists but the pod did not attach the file. */
  | { label: string; status: "stored"; entityId: string; fileSkippedReason?: string }
  | { label: string; status: "proposed"; proposalId: string | null }
  | { label: string; status: "failed"; error: string }
  /** Not sent: the pod has no store-first door. */
  | { label: string; status: "unavailable"; reason: string }
  /**
   * Sent; the job was still running when this command stopped waiting, or
   * this command could no longer read it (`note` says which). Either way the
   * pod keeps storing the file.
   */
  | { label: string; status: "running"; jobId: string; note?: string };

/**
 * The unit key of a file: stable for the same path, size and modification time,
 * so a re-run of the same import lands on the entity it already made (the key
 * is the pod's create idempotency key).
 */
export function fileUnitKey(absPath: string, size: number, mtimeMs: number): string {
  const digest = createHash("sha256").update(`${absPath}\0${size}\0${Math.trunc(mtimeMs)}`).digest("hex");
  return `import-file:${digest.slice(0, 40)}`;
}

/**
 * Store whole files as `file` entities through the bulk door: mint, PUT, ONE
 * enqueue, poll. No text is extracted from them (that is the capture door's
 * job, which cannot take a body this big). One result per file, never thrown
 * per file.
 */
export async function storeFilesFirst(
  files: Array<StoreFirstFile & { key: string }>,
  cfg: HubConfig,
  opts: { json?: boolean; workspaceId?: string; pollIntervalMs?: number; maxWaitMs?: number } = {}
): Promise<StoreFirstFileResult[]> {
  const results = new Map<string, StoreFirstFileResult>();
  const tokens = new Map<string, string>();

  for (let i = 0; i < files.length; i += UPLOAD_BATCH) {
    const batch = files.slice(i, i + UPLOAD_BATCH);
    let tickets: UploadTicket[];
    try {
      tickets = await mintUploads(
        batch.map((f) => ({ filename: f.filename, mimeType: f.mimeType, size: f.size })),
        cfg
      );
    } catch (e) {
      if (e instanceof BulkDoorUnavailable) {
        // Files already uploaded by an earlier batch still go in the job below;
        // only the ones never uploaded are reported unavailable.
        for (const f of files) {
          if (!results.has(f.key)) { // NEGATIVE CONTROL: uploaded files reported unavailable too
            results.set(f.key, { label: f.label, status: "unavailable", reason: DOOR_UNAVAILABLE });
          }
        }
        return files.map((f) => results.get(f.key)!); // NEGATIVE CONTROL
      }
      for (const f of batch) results.set(f.key, { label: f.label, status: "failed", error: (e as Error).message });
      continue;
    }
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(PUT_CONCURRENCY, batch.length) }, async () => {
        while (next < batch.length) {
          const j = next++;
          const f = batch[j]!;
          try {
            await putFile(tickets[j]!, f.absPath);
            tokens.set(f.key, tickets[j]!.uploadToken);
          } catch (e) {
            results.set(f.key, { label: f.label, status: "failed", error: (e as Error).message });
          }
        }
      })
    );
  }

  const sent = files.filter((f) => tokens.has(f.key));
  if (sent.length === 0) return files.map((f) => results.get(f.key)!);

  let jobId: string | null | undefined;
  try {
    jobId = (
      await enqueueUnits(
        sent.map((f) => ({
          key: f.key,
          title: f.filename,
          profileSlug: "file",
          properties: { ...(f.properties ?? {}), source: "import" },
          uploadToken: tokens.get(f.key),
        })),
        cfg,
        { workspaceId: opts.workspaceId }
      )
    ).jobId;
    if (!jobId) throw new Error("enqueue-units returned no job id");
  } catch (e) {
    for (const f of sent) {
      results.set(
        f.key,
        e instanceof BulkDoorUnavailable
          ? { label: f.label, status: "unavailable", reason: DOOR_UNAVAILABLE }
          : { label: f.label, status: "failed", error: (e as Error).message }
      );
    }
    return files.map((f) => results.get(f.key)!);
  }

  if (!opts.json) {
    log.dim(`  queued ${sent.length} file(s) as store-first job ${jobId} (it runs on the pod)`);
  }
  let polled: { status: UnitsJobStatus; timedOut: boolean };
  try {
    polled = await pollUnitsJob(jobId, cfg, {
      intervalMs: opts.pollIntervalMs,
      maxWaitMs: opts.maxWaitMs,
    });
  } catch (e) {
    throw e; // NEGATIVE CONTROL: a failed read throws
    // The job is queued on the pod and keeps storing these files: a failed
    // READ of it is not a failed import. Say so, never "failed".
    const note =
      `could not read job ${jobId} (${(e as Error).message}); the pod keeps storing the file. ` +
      `It appears as a file entity when the job ends; re-running the same import lands on the same entity.`;
    for (const f of sent) results.set(f.key, { label: f.label, status: "running", jobId, note });
    return files.map((f) => results.get(f.key)!);
  }
  const { status, timedOut } = polled;
  for (const f of sent) {
    if (timedOut) {
      results.set(f.key, { label: f.label, status: "running", jobId });
      continue;
    }
    const r = status.output?.results?.[f.key];
    if (!r) {
      results.set(f.key, {
        label: f.label,
        status: "failed",
        error: `job ${jobId} ended "${status.state}" without an outcome for this file`,
      });
    } else if (r.status === "stored") {
      results.set(f.key, {
        label: f.label,
        status: "stored",
        entityId: r.entityId,
        ...(!r.audio && r.audioSkippedReason ? { fileSkippedReason: r.audioSkippedReason } : {}),
      });
    } else if (r.status === "proposed") {
      results.set(f.key, { label: f.label, status: "proposed", proposalId: r.proposalId });
    } else {
      results.set(f.key, { label: f.label, status: "failed", error: r.error });
    }
  }
  return files.map((f) => results.get(f.key)!);
}
