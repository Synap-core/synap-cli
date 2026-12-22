/**
 * A run's claim on its session (plan d8d386c6 §1): BEFORE a run is launched,
 * the worker asks the pod for the session, naming the launch's process
 * (`runProcessIdentity`, the `X-Synap-Process` its MCP config carries):
 *
 *   POST /api/hub/focus-sessions/:id/run-claim  {process}
 *     200 {epoch, claimedAt}            → launch; every older run of the session is replaced
 *     409 {code: "RUN_HELD", heldBy}    → another live run works it: launch nothing
 *     426 {code: "cli_outdated", …}    → this synap is too old for the pod: launch nothing (`synap update`)
 *     404                               → a pod older than the claim: launch as before
 *
 * A replaced run learns it on the worker's poll (`X-Synap-Fenced`) and is
 * stopped; its writes are refused by the pod from the claim on.
 */

import { cliOutdatedOf, type CliOutdated } from "../lib/cli-outdated.js";
import { clientHeader, processIdentity, processKeyOf, workerRunnerHeader } from "../lib/conversation-headers.js";

/** From `@synap-core/types` once published (plan d8d386c6). */
export const RUN_HELD_CODE = "RUN_HELD";

export interface RunHolder {
  process?: string;
  computer?: string;
  since?: string;
}

export type RunClaim =
  /** `claimedAt`: when the pod granted it, on the pod's clock (absent from an older pod's answer). */
  | { kind: "claimed"; epoch?: number; claimedAt?: string }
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
  let body: { epoch?: unknown; claimedAt?: unknown; code?: unknown; heldBy?: RunHolder; error?: unknown } = {};
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: said below with the status.
  }
  if (res.ok) {
    return {
      kind: "claimed",
      ...(typeof body.epoch === "number" ? { epoch: body.epoch } : {}),
      ...(typeof body.claimedAt === "string" && Number.isFinite(Date.parse(body.claimedAt)) ? { claimedAt: body.claimedAt } : {}),
    };
  }
  if (res.status === 409 && body.code === RUN_HELD_CODE) return { kind: "held", heldBy: body.heldBy ?? {} };
  const outdated = cliOutdatedOf(res.status, body);
  if (outdated) return { kind: "outdated", ...outdated };
  throw new Error(`the pod refused the run claim (${res.status}${typeof body.code === "string" ? ` ${body.code}` : ""}): ${typeof body.error === "string" ? body.error : text.slice(0, 160)}`);
}

/**
 * The room line, said once, of a session whose run here another run replaced:
 * the session is that run's now (it answers the room), so nothing starts here
 * again unless the session is handed back.
 */
export const SUPERSEDED_ROOM_LINE =
  "Another run took this session over, so the run here stopped. The session continues with that run; it starts here again only if the session is handed back.";

/**
 * The room line of a launch that a live run holds. A holder on this same
 * computer is an earlier run here (this agent's, or another agent's on the
 * same session), still finishing; anywhere else, a run on that computer.
 * `host` (this computer's hostname) tells the holder apart; `name` (its name on
 * the pod, the hostname when absent) is what the room reads.
 */
export function heldRoomLine(host: string, heldBy: RunHolder, name: string = host): string {
  const holderHost = heldBy.process ? processKeyOf(heldBy.process).split(":")[0] : undefined;
  // This computer as a process key names it (`processIdentity`: sanitised, then lowercased).
  if (holderHost && holderHost === processKeyOf(processIdentity(host, 0, 0)).split(":")[0]) {
    return `Not started yet: an earlier run of this session on ${name} is still finishing. A new run starts once it has ended.`;
  }
  return `Not started on ${name}: a run on ${heldBy.computer ?? "another computer"} works this session. It starts here only once that run has ended.`;
}
