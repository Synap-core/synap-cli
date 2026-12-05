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
import { listPodProfiles } from "../pod.js";
import { thisComputerOn } from "../agent-binding.js";
import { enrolCommand } from "../device-connect.js";
import type { RecorderSettings } from "./settings.js";

export interface RecorderKey {
  cfg: HubConfig;
  /** What the person reads in `synap record status`. */
  describe: string;
}

const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();

/**
 * The key for the ONE pod the settings name (`podUrl`): a key resolved for
 * any other pod is refused, so a shell pointed at another pod never receives
 * this Mac's clips.
 */
export async function resolveRecorderKey(settings: RecorderSettings): Promise<RecorderKey> {
  const podUrl = settings.podUrl;
  if (!podUrl) throw new Error("No pod is set for the recorder: run `synap record install`, or `synap record config set podUrl <url> --local`.");
  const source = settings.key.source;
  if (source === "cli") {
    const cfg = await resolveHubConfig();
    if (norm(cfg.podUrl) !== norm(podUrl)) {
      throw new Error(`The CLI's key is for ${cfg.podUrl}, not the recorder's pod ${podUrl}: nothing sent.`);
    }
    return { cfg, describe: "the CLI's key in this shell" };
  }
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
        "or set another key: `synap record config set key.source cli --local`."
    );
  }
  return {
    cfg: { podUrl, apiKey: computer.computerKey, userId: "cli" },
    describe: "this Mac's own key (computer)",
  };
}
