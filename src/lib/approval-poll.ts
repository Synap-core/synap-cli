/**
 * Shared browser-approval poll loop.
 *
 * The create→approve→poll shape used by both:
 *   - CP login (`login()` in auth.ts) — the CP's RFC 8628 token endpoint,
 *     as the public client `synap-cli` (the old poll, gated by a pollSecret
 *     Bearer header, remains for a control plane from before the merge);
 *   - the pod's device door (`deviceConnect` in device-connect.ts).
 *   - (Pod agent-key approval no longer polls here: it waits on the pending
 *     key's own `/auth/key-state` — `waitForKeyLive` in key-approval.ts.)
 *
 * No localhost server, no redirect back to the CLI — the browser only APPROVES
 * a pending record; the CLI holds a secret and polls for the outcome. Every
 * failure resolves to a clean rejected/timeout instead of a dead browser tab.
 */

import { clientHeader } from "./conversation-headers.js";

export interface PollForApprovalOptions<T> {
  /** Endpoint to GET each tick. */
  url: string;
  /** Auth/other headers sent on every poll (e.g. Bearer pollSecret). */
  headers?: Record<string, string>;
  /** HTTP method. Default GET. */
  method?: "GET" | "POST";
  /** JSON body sent on every poll (POST), e.g. an RFC 8628 `device_code`. */
  body?: string;
  /**
   * Hand a 4xx JSON body to the predicates instead of treating it as a blip.
   * RFC 8628 answers every not-yet-approved poll with a 400
   * (`authorization_pending`, `slow_down`, `access_denied`, `expired_token`).
   * 5xx and unparsable bodies stay transient. Default false.
   */
  readErrorBodies?: boolean;
  /**
   * With `readErrorBodies`: the 4xx statuses that are still transient (e.g.
   * 429, a throttle), retried like a 5xx instead of read as an answer.
   */
  transientStatuses?: readonly number[];
  /**
   * The delay before the next poll, given the parsed response and the current
   * delay — RFC 8628 §3.5 `slow_down` widens it for the rest of the wait.
   * Default: unchanged.
   */
  nextIntervalMs?: (data: unknown, currentMs: number) => number;
  /** Delay between polls. Default 2000ms. */
  intervalMs?: number;
  /** Overall deadline. Default 120_000ms. */
  timeoutMs?: number;
  /** Per-request timeout. Default 30_000ms. */
  requestTimeoutMs?: number;
  /** True when the parsed response means "approved / done". */
  isApproved: (data: unknown) => boolean;
  /** True when the parsed response means "rejected / denied". */
  isRejected: (data: unknown) => boolean;
  /** Extract the result from an approved response. */
  onApproved: (data: unknown) => T;
  /** Error thrown when isRejected fires. */
  rejectedError?: string;
  /** Error thrown when the deadline elapses. */
  timeoutError?: string;
  /**
   * Called once per loop iteration, after the fetch attempt. `data` is the
   * parsed body, or null when the tick was a network blip / non-2xx / unparsable.
   *
   * Exists so a caller waiting minutes (corpus import) can show a heartbeat
   * WITHOUT forking a second poll loop. Optional and default-undefined — the
   * approval callers (CP login, agent-key) are byte-for-byte unaffected.
   */
  onTick?: (info: { data: unknown | null; elapsedMs: number }) => void;
}

/**
 * Poll `url` until the response is approved (→ resolve with `onApproved`),
 * rejected (→ throw `rejectedError`), or the deadline elapses (→ throw
 * `timeoutError`). Transient network errors and non-2xx responses are ignored
 * and simply retried until the deadline.
 */
export async function pollForApproval<T>(
  opts: PollForApprovalOptions<T>,
): Promise<T> {
  let intervalMs = opts.intervalMs ?? 2000;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const tick = (data: unknown | null): void =>
    opts.onTick?.({ data, elapsedMs: Date.now() - startedAt });

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));

    let res: Response;
    try {
      res = await fetch(opts.url, {
        method: opts.method ?? "GET",
        // Every poll names its program, so the pod's usage telemetry counts it (callers' own headers win).
        headers: { ...clientHeader("synap-cli"), ...(opts.body ? { "Content-Type": "application/json" } : {}), ...opts.headers },
        ...(opts.body ? { body: opts.body } : {}),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      tick(null);
      continue; // network blip — retry
    }
    const readable =
      res.ok ||
      (opts.readErrorBodies === true &&
        res.status >= 400 &&
        res.status < 500 &&
        !(opts.transientStatuses ?? []).includes(res.status));
    if (!readable) {
      tick(null);
      continue; // transient (throttle/5xx) — retry
    }

    const data = (await res.json().catch(() => null)) as unknown;
    if (data === null) {
      tick(null);
      continue;
    }
    tick(data);
    if (opts.nextIntervalMs) intervalMs = opts.nextIntervalMs(data, intervalMs);

    if (opts.isRejected(data)) {
      throw new Error(opts.rejectedError ?? "Request was rejected.");
    }
    if (opts.isApproved(data)) {
      return opts.onApproved(data);
    }
    // still pending — loop
  }

  throw new Error(opts.timeoutError ?? "Timed out waiting for approval.");
}
