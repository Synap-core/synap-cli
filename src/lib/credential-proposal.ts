/**
 * The pod answers an agent's credential write (add, change, remove) with a
 * proposal (202, `status: "proposed"`), and the CLI's key is an agent's. That
 * is a 2xx, so a caller that reads only the status would report a change that
 * has not happened. A key sent with the request is not kept: the person adds it
 * on the approval page.
 */

import chalk from "chalk";
import { log } from "../utils/logger.js";
import { openPodPage } from "./safe-open.js";

export interface CredentialProposal {
  status: "proposed";
  proposalId?: string;
  reviewUrl?: string;
}

export function asCredentialProposal(res: unknown): CredentialProposal | null {
  return !!res && typeof res === "object" && (res as { status?: unknown }).status === "proposed"
    ? (res as CredentialProposal)
    : null;
}

/** Say what was filed, that nothing changed yet, and where to finish it. */
export function printCredentialProposal(
  proposal: CredentialProposal,
  opts: { asked: string; keySent: boolean; podUrl: string }
): void {
  log.warn(`${opts.asked} Nothing has changed yet: it waits for your approval.`);
  if (opts.keySent) {
    log.warn("The key you entered was NOT kept. Add it on the approval page, then approve.");
  }
  if (proposal.reviewUrl) {
    console.log(`    ${chalk.cyan(proposal.reviewUrl)}`);
    if (process.stdout.isTTY) openPodPage(proposal.reviewUrl, opts.podUrl);
  } else if (proposal.proposalId) {
    console.log(`    synap open proposal ${proposal.proposalId}`);
  }
}
