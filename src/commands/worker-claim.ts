/**
 * A run's claim on its session (plan d8d386c6 §1): BEFORE a run is launched,
 * the worker asks the pod for the session, naming the launch's process
 * (`runProcessIdentity`, the `X-Synap-Process` its MCP config carries):
 *
 *   POST /api/hub/focus-sessions/:id/run-claim  {process}
 *     200 {epoch}                       → launch; every older run of the session is replaced
 *     409 {code: "RUN_HELD", heldBy}    → another live run works it: launch nothing
 *     426 {code: "cli_outdated", …}    → this synap is too old for the pod: launch nothing (`synap update`)
 *     404                               → a pod older than the claim: launch as before
 *
 * A replaced run learns it on the worker's poll (`X-Synap-Fenced`) and is
 * stopped; its writes are refused by the pod from the claim on.
 */

import { cliOutdatedOf, type CliOutdated } from "../lib/cli-outdated.js";
import { clientHeader, workerRunnerHeader } from "../lib/conversation-headers.js";

/** From `@synap-core/types` once published (plan d8d386c6). */
export const RUN_HELD_CODE = "RUN_HELD";

export interface RunHolder {
  process?: string;
  computer?: string;
  since?: string;
}

export type RunClaim =
  | { kind: "claimed"; epoch?: number }
  /** A pod older than the claim door: the run launches as it did before. */
  | { kind: "unsupported" }
  | { kind: "held"; heldBy: RunHolder }
  /** The pod needs a newer synap (`cli_outdated`): nothing starts until it is updated. */
  | ({ kind: "outdated" } & CliOutdated);

/**
 * Claim session `sessionId` for the launch `process`, on the agent's key. THROWS
 * on any other answer (a refusal, a 5xx, the network): the caller launches
 * nothing and asks again on its next tick.
 */
export async function claimRun(o: {
  podUrl: string;
  apiKey: string;
  sessionId: string;
  process: string;
  /** `once` for a `--once` worker, as on its other calls. */
  mode?: "once";
  fetchImpl?: typeof fetch;
}): Promise<RunClaim> {
  const url = `${o.podUrl.replace(/\/+$/, "")}/api/hub/focus-sessions/${encodeURIComponent(o.sessionId)}/run-claim`;
  const res = await (o.fetchImpl ?? fetch)(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${o.apiKey}`,
      "Content-Type": "application/json",
      ...clientHeader("synap-worker"),
      ...workerRunnerHeader(undefined, o.mode),
    },
    body: JSON.stringify({ process: o.process }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return { kind: "unsupported" };
  const text = await res.text();
  let body: { epoch?: unknown; code?: unknown; heldBy?: RunHolder; error?: unknown } = {};
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: said below with the status.
  }
  if (res.ok) return { kind: "claimed", ...(typeof body.epoch === "number" ? { epoch: body.epoch } : {}) };
  if (res.status === 409 && body.code === RUN_HELD_CODE) return { kind: "held", heldBy: body.heldBy ?? {} };
  const outdated = cliOutdatedOf(res.status, body);
  if (outdated) return { kind: "outdated", ...outdated };
  throw new Error(`the pod refused the run claim (${res.status}${typeof body.code === "string" ? ` ${body.code}` : ""}): ${typeof body.error === "string" ? body.error : text.slice(0, 160)}`);
}

/** The room line of a launch that another live run holds. */
export function heldRoomLine(host: string, heldBy: RunHolder): string {
  const where = heldBy.computer ? ` on ${heldBy.computer}` : "";
  const since = heldBy.since ? ` since ${heldBy.since}` : "";
  return `Not started on ${host}: another run already works this session${where}${since}. It starts here only once that run has ended.`;
}
