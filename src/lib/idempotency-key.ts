/**
 * A stable idempotency key for ONE item a command pushes to the pod.
 *
 * Decision E7 of the durable-events plan 0cd0e3bc (founder-validated in
 * 04c6d6df): send with a stable key. The pod's Hub doors honour an
 * `Idempotency-Key` header (backend `_middleware/idempotency.ts`: 24 h, keyed
 * by caller, key and body hash, only a 2xx is kept), so the same item sent
 * again (a retry after a timeout whose write did land, the same command run
 * twice) gets the first answer back instead of a second row.
 *
 * The key is derived from the item itself (its door and its body), so it is
 * the same on every send of that item and different for any other item.
 */
import { createHash } from "node:crypto";

export function itemIdempotencyKey(door: string, body: unknown): string {
  const digest = createHash("sha256")
    .update(`${door}\0${JSON.stringify(body)}`)
    .digest("hex")
    .slice(0, 40);
  return `synap-cli:${door}:${digest}`;
}
