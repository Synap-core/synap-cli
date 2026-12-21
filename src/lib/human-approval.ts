/**
 * "This one needs you" — what a command prints when the pod says approval is a
 * human step and the active key is an agent's.
 *
 * Why it exists: `synap skill approve <id>` used to print a red
 * `✗ Could not approve skill: … (HTTP 403)`. That is the DESIGNED refusal (an
 * agent that could approve would be approving its own work), but it read as a
 * malfunction and left the person to work out what to type next. This turns it
 * into a hand-off: say plainly why, then offer to open the page where the person
 * approves as themselves (Enter / y). Nothing is approved here — the page is.
 *
 * Not a security boundary and does not widen anyone's authority: the pod still
 * decides, and the answer to the prompt only opens a link on the pod's own
 * origin.
 */

import chalk from "chalk";
import { openUrl } from "@synap-core/hub-rest-client";
import { log } from "../utils/logger.js";
import { HubError, type HubConfig } from "./hub-client.js";
import { openPodPage } from "./safe-open.js";
import { terminalIo, type GuardIo } from "./review-credential.js";

/**
 * Did the pod refuse because the caller is an agent credential and the verb is
 * human-only? Matches `rejectAgentReviewer`'s 403 for any subject (proposal,
 * skill…): 403 + "agent credential" + "cannot approve". Narrow on purpose — an
 * unrelated 403 keeps rendering as its own error.
 */
export function isAgentApprovalRefusal(err: unknown): boolean {
  if (!(err instanceof HubError) || err.status !== 403) return false;
  const haystack = `${err.message} ${err.rawBody}`.toLowerCase();
  return haystack.includes("agent credential") && haystack.includes("cannot approve");
}

export interface NeedsHumanOpts {
  /** What is waiting, as a person says it: `skill "billing-notes"`. */
  subject: string;
  /** Pod id the page is addressed by (`${pod}/open/<id>` resolves the type). */
  id: string;
  /** The verb the person asked for. */
  verb?: "approve" | "revoke" | "revert";
  /**
   * Why this terminal cannot do it, finishing "…is a human step, and ___".
   * Default: it is signed in with an agent key. Pass the real reason when it is
   * another one (no key saved at all), so the line never says what is not true.
   */
  because?: string;
  cfg: Pick<HubConfig, "podUrl">;
  io?: GuardIo;
  /** Injected in tests; defaults to the system browser, pod origin only. */
  open?: (url: string) => void;
}

/** Result of the hand-off; `opened` is true only when the page was launched. */
export interface NeedsHumanResult {
  opened: boolean;
  url: string;
}

/**
 * Explain, offer, and (on yes) open. Never throws. Sets `process.exitCode = 1`
 * unless the page was opened: nothing has been approved yet, and a script
 * reading the exit status must not be told it was.
 */
export async function offerHumanApproval(opts: NeedsHumanOpts): Promise<NeedsHumanResult> {
  const verb = opts.verb ?? "approve";
  const url = openUrl(opts.cfg.podUrl, opts.id);
  const io = opts.io ?? terminalIo();

  log.heading(`This ${opts.subject} needs you`);
  log.info(`${verb[0].toUpperCase()}${verb.slice(1)} is a human step, and ${opts.because ?? "this terminal is signed in with an agent key"}.`);
  log.dim("That is deliberate: an agent that could approve would be approving its own work.");
  log.dim("Agents prepare and propose; you decide. Nothing is wrong, and nothing has changed yet.");
  log.blank();

  if (!(io.isStdinTty && io.isStdoutTty)) {
    log.info(`Open it to ${verb} as yourself:`);
    log.dim(url);
    log.dim(`or: synap open ${opts.id}`);
    process.exitCode = 1;
    return { opened: false, url };
  }

  const answer = (await io.prompt(`  Open it now to ${verb} as yourself? ${chalk.dim("[Y/n]")} `)).trim().toLowerCase();
  if (answer === "" || answer === "y" || answer === "yes") {
    const opened = openPodPage(url, opts.cfg.podUrl, opts.open);
    if (opened) {
      log.success(`Opened in your browser — ${verb} it there.`);
      log.dim(url);
      return { opened: true, url };
    }
  }
  log.info(`Whenever you are ready:`);
  log.dim(url);
  log.dim(`or: synap open ${opts.id}`);
  process.exitCode = 1;
  return { opened: false, url };
}
