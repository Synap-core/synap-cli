/**
 * The pod's refusal of a CLI below the minimum it needs (plan d8d386c6 §2):
 * HTTP 426 `{code: "cli_outdated", minimum, current}`, on the waker's poll
 * (`GET /computers/me/wakes`) and on the worker's run claim. Read here once,
 * for both. A run already claimed is never cut by it: the pod checks at the
 * claim, not on every write.
 */

/** The refusal's code. From `@synap-core/types/agents` once published (plan d8d386c6). */
export const CLI_OUTDATED_CODE = "cli_outdated";

/**
 * While refused as outdated, the waker and the worker poll this often: slower
 * than usual, still inside the pod's 150 s live window (a run already working
 * stays live) and its 2 min wake lease (the computer reads online and
 * outdated, not offline).
 */
export const OUTDATED_POLL_MS = 60_000;

export interface CliOutdated {
  minimum?: string;
  current?: string;
  /** The computer's "Update automatically" switch, when the refusal says it. */
  autoUpdate?: boolean;
}

/** The refusal in a reply, or undefined when the reply is not one (any other status or code). */
export function cliOutdatedOf(status: number, body: unknown): CliOutdated | undefined {
  if (status !== 426 || !body || typeof body !== "object") return undefined;
  const b = body as { code?: unknown; minimum?: unknown; current?: unknown; computer?: { autoUpdate?: unknown } };
  if (b.code !== CLI_OUTDATED_CODE) return undefined;
  return {
    ...(typeof b.minimum === "string" ? { minimum: b.minimum } : {}),
    ...(typeof b.current === "string" ? { current: b.current } : {}),
    ...(typeof b.computer?.autoUpdate === "boolean" ? { autoUpdate: b.computer.autoUpdate } : {}),
  };
}

/** The one line a person reads. */
export function cliOutdatedLine(o: CliOutdated): string {
  const versions = o.minimum ? ` (this computer has ${o.current ?? "an older version"}, the pod needs ${o.minimum} or newer)` : "";
  return `synap on this computer is too old for the pod${versions}: no new work starts until you run \`synap update\``;
}

/** Thrown by a poll the pod refused as outdated. */
export class CliOutdatedError extends Error {
  constructor(readonly outdated: CliOutdated) {
    super(cliOutdatedLine(outdated));
    this.name = "CliOutdatedError";
  }
}
