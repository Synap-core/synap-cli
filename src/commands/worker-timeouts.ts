/**
 * How long a worker's print run may take before it is stopped, unless
 * `--run-timeout` says otherwise. A leaf module (no imports), so the CLI's
 * help text states the same defaults the worker applies without loading it.
 */

/** A program engine's run (the program an agent's template wakes). */
export const DEFAULT_RUN_TIMEOUT_MS = 60 * 60_000;
/**
 * A `claude -p` run: longer, because the worker prompt lets a run wait 30 min
 * for a person's answer and a code run's devbox gates take 20-30 min each
 * (lead's decision on synap-cli#141).
 */
export const DEFAULT_CLAUDE_RUN_TIMEOUT_MS = 180 * 60_000;
