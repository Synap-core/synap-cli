/**
 * The guides (instruction skills) an install or an update brought and left
 * OFF, as the pod tells them: `guidesOff` on the answer of `/packages/apply`,
 * `/capabilities/apply`, `/pod/adopt`, `market.install` and
 * `/package-updates/<slug>/apply` (there a list, one entry a space).
 *
 * The pod's own sentence, printed as it is: how many are off, each with the
 * link to its page, or who can turn them on when this person may not. Said
 * apart from "not finished": an install that leaves guides off is finished.
 * Nothing here turns one on or offers to: a person reads it on its page first.
 */
import { log } from "../utils/logger.js";
import type { HubConfig } from "./hub-client.js";

/** What the field holds, one entry an install; `[]` = none, or an older pod. */
export function readGuidesOff(res: unknown): Array<Record<string, unknown>> {
  const raw = (res as { guidesOff?: unknown } | null | undefined)?.guidesOff;
  return (Array.isArray(raw) ? raw : [raw]).filter(
    (g): g is Record<string, unknown> =>
      !!g && typeof g === "object" && typeof (g as { message?: unknown }).message === "string"
  );
}

/** The sentences to print, their links opened on this pod. */
export function guidesOffLines(res: unknown, podUrl: string): string[] {
  const base = podUrl.replace(/\/+$/, "");
  const lines = readGuidesOff(res).map((g) =>
    // A guide's name is its author's: no control character reaches the terminal.
    (g.message as string)
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      // A pod that does not know its public address sends paths.
      .replace(/(^|\s)\/open\//g, `$1${base}/open/`)
  );
  return [...new Set(lines)];
}

/** Say them after an install, on their own lines. */
export function sayGuidesOff(res: unknown, cfg: Pick<HubConfig, "podUrl">): void {
  for (const line of guidesOffLines(res, cfg.podUrl)) log.info(line);
}
