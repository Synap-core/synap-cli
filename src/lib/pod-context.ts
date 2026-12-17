/**
 * Per-pod agent context.
 *
 * `configureAgentContext` used to write ONE file per agent type
 * (`~/.synap/contexts/<agentType>.md`, `<skillsDir>/synap/CONTEXT.md`), so
 * connecting a second pod overwrote the first pod's context. Each pod now owns
 * `~/.synap/contexts/<agentType>/<podKey>.md`, and the file a surface actually
 * reads (`<agentType>.md`, `CONTEXT.md`) is an aggregate of every connected pod.
 *
 * SEAM (out of scope, founder deciding the routing design): which pod a given
 * session or folder talks to. This module only guarantees no pod is erased.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureSecretDir, writeSecretFile } from "./atomic-file.js";

/** Stable, filesystem-safe key for a pod: its host (+ port), never its path. */
export function podContextKey(podUrl: string): string {
  try {
    const u = new URL(podUrl);
    return u.host.toLowerCase().replace(/[^a-z0-9.-]/g, "_");
  } catch {
    return podUrl.toLowerCase().replace(/[^a-z0-9.-]/g, "_").slice(0, 80) || "pod";
  }
}

export function contextsDir(): string {
  return path.join(os.homedir(), ".synap", "contexts");
}

/**
 * What a surface reads: the lone pod's context verbatim, or, with several
 * pods, an index naming each pod followed by every pod's context.
 */
export function renderAggregate(sections: Array<{ podUrl: string; content: string }>): string {
  if (sections.length === 1) return sections[0]!.content;
  const index = [
    "# Synap pods connected to this agent",
    "",
    ...sections.map((s) => `- ${s.podUrl}`),
    "",
    "Each pod has its own section below. Use the section of the pod you are acting on.",
    "",
  ].join("\n");
  return [index, ...sections.map((s) => `---\n\n${s.content.trimEnd()}\n`)].join("\n");
}

/**
 * Record `content` as this pod's context for `agentType` and rewrite the
 * aggregate. Returns the aggregate path and text; other pods are untouched.
 */
export function writePodContext(
  agentType: string,
  podUrl: string,
  content: string
): { aggregatePath: string; aggregate: string } {
  const root = contextsDir();
  const podDir = path.join(root, agentType);
  ensureSecretDir(podDir);
  writeSecretFile(path.join(podDir, `${podContextKey(podUrl)}.md`), content, { mode: 0o600 });

  const sections: Array<{ podUrl: string; content: string }> = [];
  for (const f of fs.readdirSync(podDir).filter((n) => n.endsWith(".md")).sort()) {
    const text = fs.readFileSync(path.join(podDir, f), "utf-8");
    const m = /^Pod:\s*(\S+)/m.exec(text);
    sections.push({ podUrl: m?.[1] ?? f.replace(/\.md$/, ""), content: text });
  }
  const aggregate = renderAggregate(sections);
  const aggregatePath = path.join(root, `${agentType}.md`);
  writeSecretFile(aggregatePath, aggregate, { mode: 0o600 });
  return { aggregatePath, aggregate };
}
