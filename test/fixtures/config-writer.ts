/**
 * One program among many for cli-config-concurrency.test.ts: waits for the
 * start file, then saves a pod, an agent and a client key, `rounds` times.
 */

import fs from "node:fs";
import path from "node:path";
import { addPodProfile, setSurfaceAgentKey } from "../../src/lib/pod.js";
import { addAgent } from "../../src/lib/agents-config.js";

async function main(): Promise<void> {
  const [id, gate, rounds] = process.argv.slice(2) as [string, string, string];
  fs.writeFileSync(path.join(gate, `ready-${id}`), "");
  while (!fs.existsSync(path.join(gate, "go"))) await new Promise((r) => setTimeout(r, 5));

  for (let i = 0; i < Number(rounds); i++) {
    const name = `p${id}-${i}`;
    const podUrl = `https://${name}.example`;
    addPodProfile(name, { podUrl, workspaceId: "", agentUserId: "", hubApiKey: "fake", savedAt: "" });
    addAgent(name, { podName: name, apiKey: "fake", createdAt: "" });
    setSurfaceAgentKey("codex", { hubApiKey: "fake", agentUserId: name, podUrl });
  }
}

void main();
