/**
 * `cli_update` (plan d8d386c6 §2): pod admin's "Update now" for this computer.
 * The waker's host runner leases it (its lease names the kind) and runs the
 * one update path, `synap update` (`runUpdate`, commands/update.ts): npm
 * installs the newest synap, then the waker's service is rewritten and
 * restarted, which ends this process. So the job is finished `done`
 * ("installed <v>, restarting") as soon as npm has installed it, BEFORE the
 * restart; the pod confirms it by the version the restarted waker's next poll
 * sends. A failed install finishes `failed` with npm's words. Nothing newer
 * than the synap here (`synap update` never installs an older one): finished
 * `done` with the update's line, nothing restarted.
 */

import {
  ABORT_LOST,
  ABORT_RUNNER_STOPPED,
  ABORT_STOPPED,
  fitFinishBody,
  HostLeaseLostError,
  type FinishBody,
  type HostHub,
  type LeasedCliUpdateJob,
} from "./wire.js";

/** How this computer updates synap (the waker builds it on `runUpdate`; fakes in tests). */
export interface CliUpdateContext {
  /**
   * Runs the update; `onInstalled` is awaited once npm installed it, before
   * anything restarts. Answers the update's exit code and what it warned.
   */
  update(
    onInstalled: (version: string | null) => Promise<void>,
    run?: {
      /** The job was stopped, its lease lost, or the runner is stopping; looked at while it waits for running work. */
      signal?: AbortSignal;
      /** Nothing newer exists: nothing installed, nothing restarted (the version here, and the line said). */
      onCurrent?: (version: string | null, line: string) => Promise<void>;
    }
  ): Promise<{ code: number; warnings: string[] }>;
}

/** The done text the pod shows (the wire contract's words). */
export function cliUpdateDoneText(version: string | null): string {
  return `installed ${version ?? "the newest version"}, restarting`;
}

/**
 * Work one leased `cli_update` to its end. Returns the finish body sent, or
 * null when the lease was lost (nothing more is said to the pod). Without a
 * context (a runner that is not the waker's), finished failed with why.
 */
export async function runCliUpdateJob(
  job: LeasedCliUpdateJob,
  d: {
    hub: Pick<HostHub, "heartbeat" | "finish">;
    log: (line: string) => void;
    cliUpdate?: CliUpdateContext;
    /** Aborted by the runner's heartbeat loop (`runJob`): a person asked to stop, the lease was lost, or the runner stops. */
    signal?: AbortSignal;
  }
): Promise<FinishBody | null> {
  const startedAt = Date.now();
  const say = (line: string) => d.log(`job ${job.id}: ${line}`);
  /** The finish already sent (from `onInstalled`), if any. */
  const sent: { body?: FinishBody } = {};
  const finish = async (status: FinishBody["status"], ok: boolean, detail: string, output?: Record<string, unknown>) => {
    const body = fitFinishBody({
      status,
      durationMs: Date.now() - startedAt,
      steps: [{ name: "update synap", ok, detail }],
      ...(output ? { output } : {}),
      ...(status === "infra" ? { infraReason: detail } : {}),
    });
    await d.hub.finish(job, body);
    say(`finished ${status}: ${detail}`);
    sent.body = { leaseId: job.leaseId, ...body };
    return sent.body;
  };
  try {
    // Person-facing words (pod admin shows them): no program internals.
    if (!d.cliUpdate) return await finish("failed", false, "This computer cannot update synap from pod admin. Run `synap update` on it.");
    const beat = await d.hub.heartbeat(job, "running");
    if (beat.stopRequested) return await finish("stopped", false, "a person asked to stop this job");
    const r = await d.cliUpdate.update(
      async (version) => {
        await finish("done", true, cliUpdateDoneText(version), version ? { installed: version } : undefined);
      },
      {
        signal: d.signal,
        onCurrent: async (version, line) => {
          await finish("done", true, line, version ? { installed: version } : undefined);
        },
      }
    );
    if (!sent.body && d.signal?.aborted) {
      const why = d.signal.reason;
      if (why === ABORT_LOST) {
        say("the lease was lost; not reported");
        return null;
      }
      if (why === ABORT_RUNNER_STOPPED) return await finish("infra", false, "Not updated: synap stopped on this computer before the update began.");
      if (why === ABORT_STOPPED) return await finish("stopped", false, "Stopped: a person asked to stop this update.");
    }
    if (sent.body) {
      // Already reported: whatever the restart says is only this computer's log.
      if (r.code !== 0) say(`after the install: ${r.warnings.join(" ") || `exit ${r.code}`}`);
      return sent.body;
    }
    return await finish("failed", false, r.warnings.join(" ") || `synap update ended with exit ${r.code}`);
  } catch (err) {
    if (err instanceof HostLeaseLostError) {
      say(`${err.message}; not reported`);
      return null;
    }
    throw err;
  }
}
