/**
 * A clip as a pod recording: its video stored as a `file`, then a Content OS
 * `content-asset` of kind `recording` whose `file-id` is that file. The same
 * shape Content Studio writes for a take (site-content-studio
 * lib/recordings/takes.ts `recordingAsset`), so its Records gallery and the
 * transcript pipeline take a promoted clip like a take.
 *
 * Used by `synap record promote` and by the `pod` destination.
 */

import fs from "node:fs";
import path from "node:path";
import { hubGet, hubPost, resolveUserId, type HubConfig } from "../hub-client.js";
import { writeGovernance } from "../capture-lane.js";
import { sendUpload } from "../../commands/upload.js";
import type { AddOutcome } from "./library-door.js";
import type { ClipSidecar } from "./outbox.js";

/** Content Studio's property keys (takes.ts TAKE_PROP), the ones a clip has facts for. */
export function recordingProperties(sidecar: ClipSidecar, fileEntityId: string): Record<string, string | number> {
  const props: Record<string, string | number> = {
    "asset-kind": "recording",
    "file-id": fileEntityId,
    "take-kind": "free",
    "recorded-at": sidecar.startedAt,
  };
  const topic = (sidecar.windowTitle || sidecar.app || "").trim();
  if (topic) props["take-topic"] = topic.slice(0, 500);
  if (sidecar.durationMs > 0) props["duration-seconds"] = Math.round(sidecar.durationMs / 100) / 10;
  if (sidecar.width > 0 && sidecar.height > 0) {
    props["frame-width"] = sidecar.width;
    props["frame-height"] = sidecar.height;
  }
  if (sidecar.fps > 0) props["frame-rate"] = sidecar.fps;
  return props;
}

export function recordingTitle(sidecar: ClipSidecar): string {
  const day = sidecar.startedAt.slice(0, 10);
  const what = sidecar.windowTitle?.trim() ? `${sidecar.app}: ${sidecar.windowTitle.trim()}` : sidecar.app;
  return `Screen recording, ${day}: ${what}`.slice(0, 200);
}

/** Step 2: the content-asset over an uploaded file. */
export async function createRecordingAsset(
  cfg: HubConfig,
  workspaceId: string,
  sidecar: ClipSidecar,
  fileEntityId: string
): Promise<AddOutcome> {
  const res = (await hubPost(
    "/entities",
    {
      userId: await resolveUserId(cfg),
      profileSlug: "content-asset",
      title: recordingTitle(sidecar),
      workspaceId,
      properties: recordingProperties(sidecar, fileEntityId),
    },
    cfg
  )) as Record<string, unknown>;
  if (writeGovernance(res) === "proposed") {
    return { kind: "proposed", proposalId: String(res.proposalId ?? ""), ...(res.reviewUrl ? { reviewUrl: String(res.reviewUrl) } : {}) };
  }
  const assetId = String(res.id ?? res.entityId ?? "");
  if (!assetId) throw new Error("the pod made the recording without saying its id");
  return { kind: "added", row: { fileEntityId, assetId } };
}

/**
 * Step 1 then step 2. A step the pod files as a proposal stops here: the
 * caller keeps the clip and waits for the person.
 */
export async function uploadRecording(
  cfg: HubConfig,
  workspaceId: string,
  videoFile: string,
  sidecar: ClipSidecar
): Promise<AddOutcome> {
  const buf = fs.readFileSync(videoFile);
  if (buf.byteLength === 0) throw new Error(`${videoFile} is empty`);
  const res = await sendUpload(
    {
      buf,
      filename: path.basename(videoFile),
      mimeType: "video/mp4",
      workspaceId,
      targetWorkspaceId: workspaceId,
      title: recordingTitle(sidecar),
      properties: {},
    },
    cfg
  );
  if (writeGovernance(res) === "proposed") {
    return { kind: "proposed", proposalId: String(res.proposalId ?? ""), ...(res.reviewUrl ? { reviewUrl: String(res.reviewUrl) } : {}) };
  }
  const fileEntityId = String(res.fileEntityId ?? "");
  if (!fileEntityId) throw new Error("the file door stored the video without saying its id");
  return createRecordingAsset(cfg, workspaceId, sidecar, fileEntityId);
}

/**
 * After the person approved a proposal of `uploadRecording`: the ids it made,
 * read from the proposal (`landed`). The file's proposal → make the asset
 * now; the asset's → done. Neither readable → THROW (the clip is kept and the
 * next pass asks again), never "sent".
 */
export async function afterRecordingApproval(
  cfg: HubConfig,
  workspaceId: string,
  sidecar: ClipSidecar,
  proposalId: string
): Promise<AddOutcome> {
  const res = (await hubGet(`/proposals/${encodeURIComponent(proposalId)}`, {}, cfg)) as Record<string, unknown>;
  const row = (res.proposal && typeof res.proposal === "object" ? res.proposal : res) as Record<string, unknown>;
  const landed = Array.isArray(row.landed) ? (row.landed as Array<Record<string, unknown>>) : [];
  const asset = landed.find((l) => l.profileSlug === "content-asset" || l.kind === "content-asset");
  if (asset?.id) return { kind: "added", row: { assetId: String(asset.id), proposalId } };
  const file = landed.find((l) => l.profileSlug === "file" || l.kind === "file") ?? landed.find((l) => typeof l.id === "string");
  if (file?.id) return createRecordingAsset(cfg, workspaceId, sidecar, String(file.id));
  throw new Error(`proposal ${proposalId} was approved, but the pod does not say what it made yet`);
}
