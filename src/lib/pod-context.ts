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
 * Before the per-pod store, `<agentType>.md` held ONE pod's context verbatim.
 * The first write after the upgrade would overwrite it with an aggregate of the
 * new pod alone, losing the first pod. So when this agent type has no per-pod
 * files yet, file the old single file under its own pod (read from its `Pod:`
 * line) first. A copy stays beside it as `<agentType>.md.legacy` (never
 * overwritten), so nothing is lost even if the old text names no pod. Once any
 * per-pod file exists this does nothing, so it is safe to call on every write.
 */
export function migrateLegacyContext(agentType: string): void {
  const root = contextsDir();
  const podDir = path.join(root, agentType);
  const legacyPath = path.join(root, `${agentType}.md`);
  if (!fs.existsSync(legacyPath)) return;
  const hasPodFiles = fs.existsSync(podDir) && fs.readdirSync(podDir).some((n) => n.endsWith(".md"));
  if (hasPodFiles) return;

  const text = fs.readFileSync(legacyPath, "utf-8");
  const backup = `${legacyPath}.legacy`;
  if (!fs.existsSync(backup)) writeSecretFile(backup, text, { mode: 0o600 });
  const pod = /^Pod:\s*(\S+)/m.exec(text)?.[1];
  if (!pod) return;
  ensureSecretDir(podDir);
  writeSecretFile(path.join(podDir, `${podContextKey(pod)}.md`), text, { mode: 0o600 });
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
  migrateLegacyContext(agentType);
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
