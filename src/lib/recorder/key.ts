/**
 * Which key the recorder's sender writes to the pod with (`settings.key`).
 *
 * Every clip is one `library.add` call. An AGENT's write is a proposal the
 * person approves, so the key decides whether recording is automatic:
 *
 * - `computer` (default): this Mac's own device-flow key (`synap init`), the
 *   one `synap worker` uses. The recorder is a program of this computer, and
 *   the pod attributes each add to it. The key holds "AI — read & propose", so
 *   its first add is a proposal: approving it with "Always" for this computer
 *   (the precise Always rules, backend #1547) lets the next ones run at once.
 * - `cli`: whatever key `synap` uses in this shell (`resolveHubConfig`).
 * - `file`: a key read from a file (0600), e.g. a person key, whose writes
 *   run at once: broad power on disk, so it is the person's explicit choice.
 */

import fs from "node:fs";
import { resolveHubConfig, type HubConfig } from "../hub-client.js";
import { getActivePodConfig, listPodProfiles } from "../pod.js";
import { thisComputerOn } from "../agent-binding.js";
import { enrolCommand } from "../device-connect.js";
import type { RecorderSettings } from "./settings.js";

export interface RecorderKey {
  cfg: HubConfig;
  /** What the person reads in `synap record status`. */
  describe: string;
}

export async function resolveRecorderKey(settings: RecorderSettings): Promise<RecorderKey> {
  const source = settings.key.source;
  if (source === "cli") {
    return { cfg: await resolveHubConfig(), describe: "the CLI's key in this shell" };
  }
  const podUrl = process.env.SYNAP_POD_URL ?? getActivePodConfig()?.podUrl;
  if (!podUrl) throw new Error("No pod is configured on this Mac: run `synap init` first.");
  if (source === "file") {
    const file = settings.key.file!;
    const stat = fs.statSync(file);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`${file} can be read by other users of this Mac: chmod 600 it before the recorder uses it.`);
    }
    const apiKey = fs.readFileSync(file, "utf8").trim();
    if (!apiKey) throw new Error(`${file} is empty: put the key in it.`);
    return { cfg: { podUrl, apiKey, userId: "cli" }, describe: `the key in ${file}` };
  }
  const profiles = listPodProfiles();
  const computer = thisComputerOn(podUrl, profiles);
  if (!computer) {
    throw new Error(
      `This Mac has no computer key for ${podUrl}. Run \`${enrolCommand(podUrl, profiles)}\`, ` +
        "or set another key: `synap record config set key.source cli`."
    );
  }
  return {
    cfg: { podUrl, apiKey: computer.computerKey, userId: "cli" },
    describe: "this Mac's own key (computer)",
  };
}
