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

/** While work stays handed to an agent, the waker starts it again after this long (room follow-ups). */
export const REWAKE_MS = 15 * 60_000;

/** "30s" | "2m" | "1h" | "45" (seconds) → milliseconds. */
export function parseInterval(raw: string | undefined, fallbackMs = 30_000): number {
  if (!raw) return fallbackMs;
  const m = /^(\d+)(ms|s|m|h)?$/.exec(raw.trim());
  if (!m) throw new Error(`Invalid interval "${raw}" — use e.g. 30s, 2m`);
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  return unit === "ms" ? n : unit === "s" ? n * 1000 : unit === "m" ? n * 60_000 : n * 3_600_000;
}
