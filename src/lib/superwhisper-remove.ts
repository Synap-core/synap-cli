/**
 * `synap import --remove --source superwhisper`: take back what an earlier
 * Superwhisper import stored, using THIS computer's import ledger as the list.
 *
 * Why the ledger: the notes carry `source: "superwhisper"`, but the pod cannot
 * filter the `note` kind by it, and a search finds them only by their words.
 * The ledger holds the exact pod id of every note this computer created.
 *
 * Why it needs a person's key: the pod answers an agent key's delete with ONE
 * PROPOSAL PER NOTE for a person to approve (thousands of cards). So an agent
 * key is refused up front, with how to sign in as yourself, and a delete that
 * the pod files for review anyway stops the run after the first one.
 *
 * What it does to a note: the pod's ordinary delete (`DELETE /entities/<id>`),
 * a soft delete. The note is hidden, not erased, and the pod can restore it.
 *
 * Safety: a dry run changes nothing; a real run needs a terminal and a typed
 * phrase that names the count (`--yes` is deliberately not honoured, as for
 * approving a proposal); progress is saved as it goes, so an interrupted run
 * resumes where it stopped; and the ledger entry is dropped only once the note
 * is gone, so a later re-import brings back exactly what was removed.
 */

import chalk from "chalk";
import { log } from "../utils/logger.js";
import { HubError, hubDelete, renderHubError, resolveHubConfig, type HubConfig } from "./hub-client.js";
import { classifyActiveCredential, type ReviewClass } from "./credential-class.js";
import { terminalIo, type GuardIo } from "./review-credential.js";
import { loadLedger, saveLedger, type LedgerEntry } from "./superwhisper-import.js";

export interface RemoveOpts {
  dryRun?: boolean;
  json?: boolean;
  podUrl?: string;
  apiKey?: string;
  /** Parallel deletes (1 to 4). */
  concurrency?: number;
}

/** Injected in tests; the defaults are the real pod, terminal and credential check. */
export interface RemoveDeps {
  cfg?: HubConfig;
  io?: GuardIo;
  del?: (path: string, cfg: HubConfig) => Promise<unknown>;
  classify?: (cfg: HubConfig) => Promise<ReviewClass>;
}

export interface RemoveResult {
  removed: number;
  alreadyGone: number;
  failed: number;
  stoppedForReview: boolean;
  refused?: "agent-key" | "no-terminal" | "not-confirmed" | "nothing-to-remove" | "dry-run";
}

const SAVE_EVERY = 50;
const PROGRESS_EVERY = 100;

/** The phrase the person types: it names the count, so it cannot be typed by habit. */
export function removeConfirmPhrase(count: number): string {
  return `remove ${count} notes`;
}

function isProposed(body: unknown): body is { status: "proposed"; proposalId?: string } {
  return typeof body === "object" && body !== null && (body as { status?: unknown }).status === "proposed";
}

export async function removeSuperwhisperImport(opts: RemoveOpts, deps: RemoveDeps = {}): Promise<RemoveResult> {
  const result: RemoveResult = { removed: 0, alreadyGone: 0, failed: 0, stoppedForReview: false };
  const ledger = loadLedger();
  const targets = Object.values(ledger.entries).filter((e): e is LedgerEntry & { entityId: string } => Boolean(e.entityId));
  const parked = Object.values(ledger.entries).filter((e) => !e.entityId && e.proposalId).length;

  if (targets.length === 0) {
    log.info("Nothing to remove: this computer's import ledger holds no Superwhisper notes.");
    if (parked > 0) log.dim(`${parked} recording(s) are still waiting for review on the pod; they are not notes yet.`);
    return { ...result, refused: "nothing-to-remove" };
  }

  const withAudio = targets.filter((e) => e.hasAudio).length;
  const dates = targets.map((e) => e.storedAt).filter(Boolean).sort();
  const span = dates.length ? ` (imported ${dates[0].slice(0, 10)} to ${dates[dates.length - 1].slice(0, 10)})` : "";
  log.heading(`${targets.length} Superwhisper notes on your pod${span}`);
  log.info(`${withAudio} have their audio attached. They are listed in this computer's import ledger.`);
  if (parked > 0) log.dim(`${parked} more are waiting for review on the pod; those are left alone.`);

  if (opts.dryRun) {
    log.blank();
    log.info("Dry run: nothing was removed.");
    return { ...result, refused: "dry-run" };
  }

  const cfg = deps.cfg ?? (await resolveHubConfig(opts));

  // A person's key, or nothing: an agent's delete becomes one proposal per note.
  const credential = await (deps.classify ?? classifyActiveCredential)(cfg);
  if (credential === "agent") {
    log.blank();
    log.info("Removing these notes needs you.");
    log.dim("This terminal is signed in with an agent key. The pod answers an agent's delete with one");
    log.dim(`proposal per note, ${targets.length} cards for you to approve. Nothing has been removed.`);
    log.blank();
    log.info("Sign in as yourself, then run the same command again:");
    log.dim("synap login --reconnect");
    log.dim("synap whoami      (it should say: Is agent: no)");
    process.exitCode = 1;
    return { ...result, refused: "agent-key" };
  }

  const io = deps.io ?? terminalIo();
  if (!(io.isStdinTty && io.isStdoutTty)) {
    log.blank();
    log.info("Run this from a terminal: it asks you to type a confirmation, and nothing else can answer it.");
    process.exitCode = 1;
    return { ...result, refused: "no-terminal" };
  }

  const phrase = removeConfirmPhrase(targets.length);
  log.blank();
  log.info("They will be hidden, not erased: the pod can restore them. A later import brings back what you remove.");
  const typed = (await io.prompt(`  Type "${phrase}" to continue: `)).trim();
  if (typed !== phrase) {
    log.info("That is not the phrase, so nothing was removed.");
    process.exitCode = 1;
    return { ...result, refused: "not-confirmed" };
  }

  const del = deps.del ?? hubDelete;
  const queue = [...targets];
  const concurrency = Math.min(4, Math.max(1, opts.concurrency ?? 3));
  let sinceSave = 0;
  let done = 0;
  let authStop = false;

  const forget = (e: LedgerEntry) => {
    delete ledger.entries[e.recordingId];
    if (++sinceSave >= SAVE_EVERY) {
      saveLedger(ledger);
      sinceSave = 0;
    }
  };

  const worker = async () => {
    for (;;) {
      if (result.stoppedForReview || authStop) return;
      const entry = queue.shift();
      if (!entry) return;
      try {
        const body = await del(`/entities/${encodeURIComponent(entry.entityId)}`, cfg);
        if (isProposed(body)) {
          // The pod filed this delete for review instead of doing it: never pile up more.
          result.stoppedForReview = true;
          return;
        }
        result.removed++;
        forget(entry);
      } catch (err) {
        if (err instanceof HubError && err.status === 404) {
          result.alreadyGone++;
          forget(entry);
        } else if (err instanceof HubError && (err.status === 401 || err.status === 403)) {
          authStop = true;
          result.failed++;
          renderHubError(err);
          return;
        } else {
          result.failed++;
        }
      }
      done++;
      if (done % PROGRESS_EVERY === 0) log.dim(`${done} of ${targets.length} handled`);
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    saveLedger(ledger);
  }

  log.blank();
  if (result.stoppedForReview) {
    log.info("Stopped: your pod files each delete for review instead of doing it.");
    log.dim("That would be one card per note. Nothing more was sent; check your pod's review rules for this key.");
    process.exitCode = 1;
  }
  log.success(`${result.removed} removed${result.alreadyGone ? `, ${result.alreadyGone} were already gone` : ""}`);
  if (result.failed > 0) {
    log.warn(`${result.failed} could not be removed and stay in the ledger. Run the command again to retry them.`);
    process.exitCode = 1;
  }
  const left = Object.values(ledger.entries).filter((e) => e.entityId).length;
  if (left > 0 && !result.stoppedForReview && result.failed === 0) log.dim(`${chalk.dim(String(left))} still listed.`);
  return result;
}
