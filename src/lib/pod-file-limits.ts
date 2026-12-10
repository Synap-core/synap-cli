/**
 * What a pod refuses by SIZE or TYPE, mirrored so the CLI refuses first.
 *
 * A request the pod will refuse is never sent: the person gets the reason
 * before any bytes move, and the rest of the run goes on. Every value mirrors
 * the backend and names its source; when one changes there, change it here.
 */

import { HubError } from "./hub-client.js";

const MB = 1024 * 1024;

/**
 * The pod's default request-body cap: `requestSizeLimit` in the api
 * (`apps/api/src/middleware/security.ts`, 10 MB on every hub route but the
 * multipart source-file doors). A body over it is a 413 before any handler.
 */
export const POD_BODY_MAX_BYTES = 10 * MB;

/**
 * `POST /import/enqueue-corpus` has its own, larger cap: the backend's
 * `MAX_LARGE_CONTENT_BYTES` (48 MB, `packages/api/src/routers/import.ts`,
 * the AnalyzeLargeImportSchema budget), exempted from the 10 MB default. An
 * older pod still holding that door at 10 MB answers 413, which
 * `payloadTooLargeMessage` explains.
 */
export const CORPUS_BODY_MAX_BYTES = 48 * MB;

/** The buffered multipart door's ceiling (the pod holds that body in memory). */
export const MAX_BUFFERED_BYTES = 10 * MB;

/**
 * Mirror of the pod's per-mime file caps (C4, `maxUploadBytesForMimeType` in
 * `@synap-core/types/capability-media`) — refuse before any round-trip.
 */
export function maxUploadBytesForMime(mime: string): number {
  if (mime.startsWith("video/")) return 500 * MB;
  if (mime.startsWith("audio/")) return 100 * MB;
  if (mime === "application/zip") return 200 * MB;
  if (mime.startsWith("font/")) return 5 * MB;
  return MAX_BUFFERED_BYTES;
}

/**
 * Types the pod's file store accepts (`isAllowedMimeType`, backend
 * `routers/file-upload.ts`). A presigned mint is all-or-nothing per batch, so
 * one refused type would sink every file minted with it.
 */
const STORABLE_MIME_TYPES = new Set([
  "application/pdf",
  "text/csv",
  "text/plain",
  "text/markdown",
  "application/json",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
  "text/html",
]);

export function podStoresMimeType(mime: string): boolean {
  if (mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/")) {
    return true;
  }
  return STORABLE_MIME_TYPES.has(mime);
}

/** Bytes as a short human size: `7.4 MB`, `512 KB`. */
export function formatBytes(bytes: number): string {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** A body this CLI refused to send because the pod would refuse it. */
export class BodyTooLargeError extends Error {
  constructor(
    readonly door: string,
    readonly bytes: number,
    readonly capBytes: number,
    hint: string
  ) {
    super(
      `not sent: the ${door} request would be ${formatBytes(bytes)}, over the pod's ` +
        `${formatBytes(capBytes)} request cap. ${hint}`
    );
    this.name = "BodyTooLargeError";
  }
}

/** The serialized size of a JSON body, as it goes on the wire. */
export function jsonBodyBytes(body: unknown): number {
  return Buffer.byteLength(JSON.stringify(body), "utf8");
}

/** Throw `BodyTooLargeError` when `body` would be refused for its size. */
export function assertBodyFits(
  door: string,
  body: unknown,
  hint: string,
  capBytes: number = POD_BODY_MAX_BYTES
): void {
  const bytes = jsonBodyBytes(body);
  if (bytes > capBytes) {
    throw new BodyTooLargeError(door, bytes, capBytes, hint);
  }
}

/**
 * Say plainly what a 413 means: a pod (older, or behind a stricter proxy)
 * refused a body the CLI believed fit. Returns null for any other error.
 */
export function payloadTooLargeMessage(e: unknown, what: string): string | null {
  if (!(e instanceof HubError) || e.status !== 413) return null;
  const said = e.detail ? ` (the pod said: ${e.detail})` : "";
  return (
    `the pod refused ${what} as too large (HTTP 413)${said}. Nothing from that request was imported. ` +
    `Import fewer files at once, or this file on its own.`
  );
}
