/**
 * The worker's and the waker's times: how long a worker's print run may take
 * before it is stopped, unless `--run-timeout` says otherwise, and how often
 * the waker starts an agent again while its work stays handed. A leaf module
 * (no imports), so the CLI's help text states the same defaults the worker
 * applies without loading it, and the waker reads them without the worker.
 */

/** A program engine's run (the program an agent's template wakes). */
export const DEFAULT_RUN_TIMEOUT_MS = 60 * 60_000;
/**
 * A `claude -p` run: longer, because the worker prompt lets a run wait 30 min
 * for a person's answer and a code run's devbox gates take 20-30 min each
 * (lead's decision on synap-cli#141).
 */
export const DEFAULT_CLAUDE_RUN_TIMEOUT_MS = 180 * 60_000;

/**
 * While work stays handed to an agent, the waker starts it again after this long (room follow-ups), on a
 * pod without the long-poll only: a pod with it moves the session's mark for every wake it means.
 */
export const REWAKE_MS = 15 * 60_000;
/** The longest a GitHub refusal stands: REWAKE_MS doubled per consecutive refusal of the same code, capped here (15, 30, 60, 120, 240 min). */
export const REFUSED_MAX_MS = 240 * 60_000;

/**
 * A code session whose GitHub pass failed for a passing reason (a rate limit, a 5xx, the network) is not
 * claimed again before this long, doubled at each failure in a row, at most {@link REWAKE_MS}: every claim
 * is a fresh epoch, so the pod's passes-per-run limit alone would never slow the retries.
 */
export const PASS_RETRY_MS = 60_000;

/**
 * A handed session whose run on this computer ended this long ago, with
 * nothing new in its room since, is said once to have ended here (its room
 * hears what to do), and the waker stops re-waking its agent for it.
 */
export const ENDED_SAY_AFTER_MS = 24 * 60 * 60_000;
/**
 * Once said, the waker skips that session for this long after each look that
 * found nothing new, instead of every {@link REWAKE_MS}: a room post is still
 * read, within a day (at once when the agent is woken for other work). On a pod
 * with the long-poll the skip stands until the pod's mark moves (`endedSessionIds`).
 */
export const ENDED_REWAKE_MS = 24 * 60 * 60_000;

/** "30s" | "2m" | "1h" | "45" (seconds) → milliseconds. */
export function parseInterval(raw: string | undefined, fallbackMs = 30_000): number {
  if (!raw) return fallbackMs;
  const m = /^(\d+)(ms|s|m|h)?$/.exec(raw.trim());
  if (!m) throw new Error(`Invalid interval "${raw}" — use e.g. 30s, 2m`);
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  return unit === "ms" ? n : unit === "s" ? n * 1000 : unit === "m" ? n * 60_000 : n * 3_600_000;
}
