/**
 * The recorder's outbox and its sender (`synap record send`, run every minute
 * by the worker): each finished clip (`<name>.mp4` + `<name>.json`, written
 * by the menu-bar app) goes to its destination, and its local copy is
 * deleted ONLY once the pod confirms the row for THESE bytes (decision D7).
 * A failed send is retried later and never deleted.
 *
 * The bytes travel through the pod (backend#1680, founder decision
 * 0cdd4dff): the clip is stored as a pod file, then `library.add` names that
 * file; the library's computer downloads it and its engine files it, and the
 * pod deletes its copy once the engine confirmed the row. No computer reaches
 * another (the rsync over SSH this replaced is gone).
 *
 * One clip's progress lives beside it in `<name>.send.json`:
 *
 *   pending  ──store the clip as a pod file──▶ uploaded {fileId} | proposed (the file) | refused (too big)
 *   uploaded ──library.add {source: fileId}──▶ added (finalize) | running | proposed (the add) | refused
 *   running  ──poll the host job──▶ the same answers
 *   proposed ──approved: the file's ──▶ uploaded (its id read from the proposal)
 *            ──approved: the add's ──▶ pending again: the pod deleted its copy once the approved add
 *              confirmed it, so the bytes go again and the add answers the row it holds (screenlib is
 *              idempotent on sha256)
 *            ──rejected──▶ refused
 *   any step that THROWS: the stage stays, attempts+1, retried after a backoff
 *
 * A host job that failed is not polled forever: the next round adds AGAIN,
 * with the same pod file while the pod still keeps it (it does for 7 days
 * after an add it did not confirm), else with a new upload. A refusal of an
 * add that reused a file is tried once with a fresh upload (the copy may be
 * gone) before it counts as refused.
 *
 * `refused` is never retried by itself (it says why in `synap record status`);
 * `synap record send --retry` puts it back to `pending` (uploaded again).
 *
 * Every effect goes through `SendDeps`, so the machine is tested with the
 * upload and the doors mocked (test/record-outbox.test.ts).
 */

import fs from "node:fs";
import path from "node:path";
import type { AddOutcome, UploadOutcome } from "./library-door.js";
import { writeFileAtomic } from "../atomic-file.js";

/** A clip's name: what the app writes (`20261203T182011Z_claude_macbook-pro`). No dots, so never `..`. */
export const CLIP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/;

export function isSafeClipName(name: string): boolean {
  return CLIP_NAME_RE.test(name);
}

/** The sidecar the app writes next to each clip (ClipRecorder.swift `ClipInfo`). */
export interface ClipSidecar {
  name: string;
  app: string;
  bundleId: string;
  windowTitle: string;
  windowTitles?: string[];
  startedAt: string;
  endedAt: string;
  durationMs: number;
  device: string;
  width: number;
  height: number;
  fps: number;
  codec: string;
  bytes: number;
  mode?: string;
  recorder?: string;
}

export interface Clip {
  name: string;
  dir: string;
  video: string;
  sidecarFile: string;
  sidecar: ClipSidecar;
}

export type SendStage = "pending" | "uploaded" | "running" | "proposed" | "refused";

/** A pod file a failed add kept is used again this long after its upload (the pod keeps it 7 days after its latest add). */
export const RELAY_REUSE_DAYS = 6;

export interface SendState {
  name: string;
  stage: SendStage;
  attempts: number;
  nextAttemptAt?: string;
  lastError?: string;
  sha256?: string;
  /** The clip as a pod file (`uploaded`), and when it was stored. */
  fileId?: string;
  uploadedAt?: string;
  /** This add uses a pod file an earlier, failed add already used. */
  fileReused?: boolean;
  hostJobId?: string;
  /**
   * Which add this is: a new round after a host job that failed, or a
   * `--retry`, so the door's idempotency key asks for a NEW run instead of
   * answering the old one again.
   */
  round?: number;
  proposalId?: string;
  reviewUrl?: string;
  /** What the proposal is for: storing the file, or the library add. */
  proposalFor?: "upload" | "add";
  /** The add's proposal the person approved: the next add says so in its idempotency key. */
  afterProposalId?: string;
  updatedAt: string;
}

export type ProposalOutcome = "approved" | "rejected" | "pending" | "unknown";

/**
 * Where a clip goes. `library`: stored as a pod file first (`upload`), then
 * added by the door. `pod`: no upload step, `add` stores it itself.
 */
export interface Deliverer {
  /** Store the clip as a pod file before `add` (a library destination). */
  upload?(clip: Clip, sha256: string): Promise<UploadOutcome>;
  /** The person approved the file's proposal: the file's id (throws while the pod cannot say yet). */
  uploadApproved?(proposalId: string): Promise<string>;
  /** `fileId`: the clip as a pod file (`upload`); `afterProposalId`: the add the person approved before. */
  add(clip: Clip, sha256: string, round: number, fileId?: string, afterProposalId?: string): Promise<AddOutcome>;
  poll(hostJobId: string): Promise<AddOutcome>;
  /** No upload step: the person approved the add's proposal: what does the pod say now? */
  afterApproval(clip: Clip, sha256: string, proposalId: string): Promise<AddOutcome>;
}

export interface SendDeps {
  now: () => Date;
  sha256: (file: string) => Promise<string>;
  deliverer: Deliverer;
  proposalOutcome: (proposalId: string) => Promise<ProposalOutcome>;
  /** Days to keep a sent clip in `sent/` (0: delete it once confirmed). */
  keepLocalDays: number;
  sentDir: string;
  ledgerFile: string;
  destination: string;
}

export type SendResult =
  | { name: string; result: "sent"; row: Record<string, unknown> }
  | { name: string; result: "waiting"; until: string; lastError?: string }
  | { name: string; result: "retry"; error: string; nextAttemptAt: string }
  | { name: string; result: "running"; hostJobId: string }
  | { name: string; result: "proposed"; proposalId: string; reviewUrl?: string }
  | { name: string; result: "refused"; reason: string }
  | { name: string; result: "skipped"; reason: string };

// ─── the clips on disk ────────────────────────────────────────────────────────

const stateFile = (dir: string, name: string) => path.join(dir, `${name}.send.json`);

/**
 * The finished clips in a folder: a `<name>.json` with its `<name>.mp4`. A
 * file whose name is not a safe clip name, or a sidecar that does not parse,
 * is reported as skipped: never sent, never deleted.
 */
export function listClips(dir: string): { clips: Clip[]; skipped: SendResult[] } {
  const clips: Clip[] = [];
  const skipped: SendResult[] = [];
  if (!fs.existsSync(dir)) return { clips, skipped };
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith(".json") || file.endsWith(".send.json")) continue;
    const name = file.slice(0, -".json".length);
    if (!isSafeClipName(name)) {
      skipped.push({ name, result: "skipped", reason: "not a clip name the recorder writes (letters, digits, '_' and '-' only)" });
      continue;
    }
    const video = path.join(dir, `${name}.mp4`);
    if (!fs.existsSync(video)) continue; // the app moves the video first: a lone sidecar is not ours yet
    let sidecar: ClipSidecar;
    try {
      sidecar = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as ClipSidecar;
    } catch (err) {
      skipped.push({ name, result: "skipped", reason: `its info file does not parse: ${(err as Error).message}` });
      continue;
    }
    clips.push({ name, dir, video, sidecarFile: path.join(dir, file), sidecar });
  }
  return { clips, skipped };
}

export function readSendState(dir: string, name: string): SendState | null {
  const file = stateFile(dir, name);
  if (!fs.existsSync(file)) return null;
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as SendState;
  // `copied`: an earlier sender's rsync to a library's _incoming/. That copy is not a pod file: send it again.
  if ((state.stage as string) === "copied") return { ...state, stage: "pending" };
  return state;
}

function writeSendState(dir: string, state: SendState): void {
  // Atomic (temp file, fsync, rename) and 0600 whatever the file was before.
  writeFileAtomic(stateFile(dir, state.name), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

/**
 * The sha256 a library row names: screenlib puts it in `values.sha256` (and
 * uses it as the row's `key`). Null when the row names none.
 */
export function rowSha(row: Record<string, unknown>): string | null {
  const values = row.values && typeof row.values === "object" ? (row.values as Record<string, unknown>) : {};
  for (const v of [values.sha256, row.sha256, row.key]) {
    if (typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) return v;
  }
  return null;
}

/** Minutes to wait after the n-th failed attempt: 1, 2, 4 … capped at 60. */
export function backoffMinutes(attempts: number): number {
  return Math.min(60, 2 ** Math.max(0, attempts - 1));
}

// ─── one clip ─────────────────────────────────────────────────────────────────

export async function sendClip(clip: Clip, deps: SendDeps, opts: { retryRefused?: boolean } = {}): Promise<SendResult> {
  const now = deps.now();
  const stamp = () => deps.now().toISOString();
  let state: SendState = readSendState(clip.dir, clip.name) ?? {
    name: clip.name,
    stage: "pending",
    attempts: 0,
    updatedAt: stamp(),
  };

  if (state.stage === "refused") {
    if (!opts.retryRefused) return { name: clip.name, result: "refused", reason: state.lastError ?? "refused" };
    // From the upload again: the pod may no longer keep the file a refused add named.
    state = { ...state, ...FRESH, stage: "pending", round: (state.round ?? 0) + 1, attempts: 0 };
  }
  if (state.nextAttemptAt && Date.parse(state.nextAttemptAt) > now.getTime()) {
    return { name: clip.name, result: "waiting", until: state.nextAttemptAt, ...(state.lastError ? { lastError: state.lastError } : {}) };
  }

  const save = (next: Partial<SendState>) => {
    state = { ...state, ...next, updatedAt: stamp() };
    writeSendState(clip.dir, state);
  };
  const { deliverer } = deps;

  try {
    if (!state.sha256) save({ sha256: await deps.sha256(clip.video) });
    const sha = state.sha256!;

    let outcome: AddOutcome | null = null;
    if (state.stage === "proposed") {
      const decided = await deps.proposalOutcome(state.proposalId!);
      if (decided === "pending" || decided === "unknown") {
        return { name: clip.name, result: "proposed", proposalId: state.proposalId!, ...(state.reviewUrl ? { reviewUrl: state.reviewUrl } : {}) };
      }
      if (decided === "rejected") {
        save({ stage: "refused", lastError: `the person declined proposal ${state.proposalId}` });
        return { name: clip.name, result: "refused", reason: state.lastError! };
      }
      const approved = state.proposalId!;
      if (state.proposalFor === "upload" && deliverer.uploadApproved) {
        const fileId = await deliverer.uploadApproved(approved);
        save({ stage: "uploaded", fileId, uploadedAt: stamp(), fileReused: false, proposalId: undefined, reviewUrl: undefined, proposalFor: undefined });
      } else if (deliverer.upload) {
        // The approved add ran with the pod file, which the pod deleted once its row was confirmed. The same
        // bytes go again: the library answers the row it holds for them (or adds them, if that run failed).
        save({ ...FRESH, stage: "pending", round: (state.round ?? 0) + 1, afterProposalId: approved, proposalId: undefined, reviewUrl: undefined, proposalFor: undefined });
      } else {
        outcome = await deliverer.afterApproval(clip, sha, approved);
      }
    }

    if (!outcome && state.stage === "pending") {
      if (!deliverer.upload) {
        save({ stage: "uploaded" });
      } else {
        const up = await deliverer.upload(clip, sha);
        if (up.kind === "refused") {
          save({ stage: "refused", lastError: up.reason });
          return { name: clip.name, result: "refused", reason: up.reason };
        }
        if (up.kind === "proposed") {
          save({ stage: "proposed", proposalFor: "upload", proposalId: up.proposalId, ...(up.reviewUrl ? { reviewUrl: up.reviewUrl } : {}), attempts: 0, lastError: undefined, nextAttemptAt: undefined });
          return { name: clip.name, result: "proposed", proposalId: up.proposalId, ...(up.reviewUrl ? { reviewUrl: up.reviewUrl } : {}) };
        }
        save({ stage: "uploaded", fileId: up.fileId, uploadedAt: stamp(), fileReused: false });
      }
    }

    if (!outcome && state.stage === "uploaded") {
      outcome = await deliverer.add(clip, sha, state.round ?? 0, state.fileId, state.afterProposalId);
    } else if (!outcome && state.stage === "running") {
      outcome = await deliverer.poll(state.hostJobId!);
    }
    if (!outcome) throw new Error(`clip in an unknown stage "${state.stage}"`);

    switch (outcome.kind) {
      case "added": {
        // D7: the Mac's copy goes only when the row is THIS clip's bytes.
        const confirmed = rowSha(outcome.row);
        if (confirmed !== sha) {
          throw new Error(
            confirmed
              ? `the library answered a row for other bytes (${confirmed.slice(0, 12)}…, this clip is ${sha.slice(0, 12)}…)`
              : "the library's row does not say its sha256: the clip is kept"
          );
        }
        finalize(clip, sha, outcome.row, deps);
        return { name: clip.name, result: "sent", row: outcome.row };
      }
      case "running":
        save({ stage: "running", hostJobId: outcome.hostJobId, attempts: 0, lastError: undefined, nextAttemptAt: undefined });
        return { name: clip.name, result: "running", hostJobId: outcome.hostJobId };
      case "proposed":
        save({
          stage: "proposed",
          proposalFor: "add",
          proposalId: outcome.proposalId,
          ...(outcome.reviewUrl ? { reviewUrl: outcome.reviewUrl } : {}),
          attempts: 0,
          lastError: undefined,
          nextAttemptAt: undefined,
        });
        return { name: clip.name, result: "proposed", proposalId: outcome.proposalId, ...(outcome.reviewUrl ? { reviewUrl: outcome.reviewUrl } : {}) };
      default: {
        if (state.fileReused) {
          // The add reused a pod file a failed add kept: it may be gone. Once more with a fresh upload.
          const attempts = state.attempts + 1;
          const nextAttemptAt = new Date(now.getTime() + backoffMinutes(attempts) * 60_000).toISOString();
          const error = `${outcome.reason} (the pod file was used before: uploaded again)`.slice(0, 500);
          save({ ...FRESH, stage: "pending", round: (state.round ?? 0) + 1, attempts, nextAttemptAt, lastError: error });
          return { name: clip.name, result: "retry", error, nextAttemptAt };
        }
        save({ stage: "refused", lastError: outcome.reason });
        return { name: clip.name, result: "refused", reason: outcome.reason };
      }
    }
  } catch (err) {
    const attempts = state.attempts + 1;
    const nextAttemptAt = new Date(now.getTime() + backoffMinutes(attempts) * 60_000).toISOString();
    const error = (err as Error).message.slice(0, 500);
    if (state.stage === "running") {
      // The host job failed (or could not be read): the next try is a NEW add round, never the same failed job
      // polled forever. The pod keeps the file of an add it did not confirm: used again while it is recent.
      const uploaded = state.uploadedAt ? Date.parse(state.uploadedAt) : NaN;
      const reuse = !!state.fileId && Number.isFinite(uploaded) && now.getTime() - uploaded < RELAY_REUSE_DAYS * 86_400_000;
      save({
        ...(reuse ? { stage: "uploaded" as const, fileReused: true } : { ...FRESH, stage: "pending" as const }),
        round: (state.round ?? 0) + 1,
        hostJobId: undefined,
        attempts,
        nextAttemptAt,
        lastError: error,
      });
      return { name: clip.name, result: "retry", error, nextAttemptAt };
    }
    save({ attempts, nextAttemptAt, lastError: error });
    return { name: clip.name, result: "retry", error, nextAttemptAt };
  }
}

/** What a fresh upload clears: no pod file, no reuse, no approved proposal still pending its re-add. */
const FRESH: Partial<SendState> = {
  fileId: undefined,
  uploadedAt: undefined,
  fileReused: false,
  hostJobId: undefined,
  lastError: undefined,
  nextAttemptAt: undefined,
};

/**
 * The pod confirmed the row: write the ledger line, then remove the local
 * copy (or keep it in `sent/` for `keepLocalDays`). The ledger comes first so
 * a crash between the two leaves a clip that is sent again (the library keys
 * clips by sha256), never a clip deleted without a record.
 */
function finalize(clip: Clip, sha256: string, row: Record<string, unknown>, deps: SendDeps): void {
  const line = {
    name: clip.name,
    sha256,
    sentAt: deps.now().toISOString(),
    destination: deps.destination,
    row,
    sidecar: clip.sidecar,
  };
  fs.mkdirSync(path.dirname(deps.ledgerFile), { recursive: true, mode: 0o700 });
  fs.appendFileSync(deps.ledgerFile, JSON.stringify(line) + "\n", { mode: 0o600 });
  fs.chmodSync(deps.ledgerFile, 0o600); // the mode above applies only when the file is created
  if (deps.keepLocalDays > 0) {
    fs.mkdirSync(deps.sentDir, { recursive: true, mode: 0o700 });
    fs.renameSync(clip.video, path.join(deps.sentDir, `${clip.name}.mp4`));
    fs.renameSync(clip.sidecarFile, path.join(deps.sentDir, `${clip.name}.json`));
  } else {
    fs.rmSync(clip.video, { force: true });
    fs.rmSync(clip.sidecarFile, { force: true });
  }
  fs.rmSync(stateFile(clip.dir, clip.name), { force: true });
}

// ─── a pass over the outbox ───────────────────────────────────────────────────

export async function sendPass(outbox: string, deps: SendDeps, opts: { retryRefused?: boolean } = {}): Promise<SendResult[]> {
  const { clips, skipped } = listClips(outbox);
  const results: SendResult[] = [...skipped];
  for (const clip of clips) results.push(await sendClip(clip, deps, opts));
  return results;
}

/**
 * Clips the library refused, or whose proposal still waits, are deleted once
 * they ended more than `days` ago (`status` lists them before). A clip still
 * being retried (a network failure) is not: it has not been refused.
 */
export function expireUnsent(outbox: string, days: number, now: Date): string[] {
  const cutoff = now.getTime() - days * 86_400_000;
  const expired: string[] = [];
  for (const clip of listClips(outbox).clips) {
    const state = readSendState(clip.dir, clip.name);
    if (!state || (state.stage !== "refused" && state.stage !== "proposed")) continue;
    const ended = Date.parse(clip.sidecar.endedAt);
    if (!Number.isFinite(ended) || ended >= cutoff) continue;
    fs.rmSync(clip.video, { force: true });
    fs.rmSync(clip.sidecarFile, { force: true });
    fs.rmSync(stateFile(clip.dir, clip.name), { force: true });
    expired.push(clip.name);
  }
  return expired;
}

/** Clips in `sent/` older than `keepLocalDays` (by their end time) are deleted. */
export function pruneSent(sentDir: string, keepLocalDays: number, now: Date): string[] {
  if (keepLocalDays <= 0) return [];
  return pruneOlderThan(sentDir, new Date(now.getTime() - keepLocalDays * 86_400_000));
}

// ─── buffer mode ──────────────────────────────────────────────────────────────

/** Buffer mode keeps only the last `bufferMinutes`: older clips are deleted. */
export function pruneBuffer(bufferDir: string, bufferMinutes: number, now: Date): string[] {
  return pruneOlderThan(bufferDir, new Date(now.getTime() - bufferMinutes * 60_000));
}

/**
 * Delete the clips that ENDED before `cutoff`. A video with no info file (the
 * app moves the video, then its info) is judged by its file time, with five
 * more minutes of grace. A sidecar that does not parse is kept: never delete
 * what cannot be read.
 */
function pruneOlderThan(dir: string, cutoff: Date): string[] {
  if (!fs.existsSync(dir)) return [];
  const deleted: string[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".mp4")) continue;
    const name = file.slice(0, -".mp4".length);
    if (!isSafeClipName(name)) continue;
    const video = path.join(dir, file);
    const sidecarFile = path.join(dir, `${name}.json`);
    let endedAt: number;
    if (fs.existsSync(sidecarFile)) {
      let sidecar: Partial<ClipSidecar>;
      try {
        sidecar = JSON.parse(fs.readFileSync(sidecarFile, "utf8")) as Partial<ClipSidecar>;
      } catch {
        continue; // unreadable: kept, never deleted on a guess
      }
      endedAt = Date.parse(String(sidecar.endedAt ?? ""));
      if (!Number.isFinite(endedAt)) continue;
    } else {
      endedAt = fs.statSync(video).mtimeMs + 5 * 60_000;
    }
    if (endedAt < cutoff.getTime()) {
      fs.rmSync(video, { force: true });
      fs.rmSync(sidecarFile, { force: true });
      deleted.push(name);
    }
  }
  return deleted.sort();
}

/** The buffered clips that overlap the last `minutes` (they END inside the window). */
export function selectForKeep(clips: Clip[], minutes: number, now: Date): Clip[] {
  const from = now.getTime() - minutes * 60_000;
  return clips.filter((c) => {
    const ended = Date.parse(c.sidecar.endedAt);
    return Number.isFinite(ended) && ended >= from;
  });
}

/** Move kept clips from the buffer into the outbox (video first, then its info). */
export function moveToOutbox(clips: Clip[], outbox: string): string[] {
  fs.mkdirSync(outbox, { recursive: true });
  for (const c of clips) {
    fs.renameSync(c.video, path.join(outbox, `${c.name}.mp4`));
    fs.renameSync(c.sidecarFile, path.join(outbox, `${c.name}.json`));
  }
  return clips.map((c) => c.name);
}
