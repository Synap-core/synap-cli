/**
 * The ONE read of an agent template's facts for every caller that used to
 * open this synap's bundled catalog first (`synap agents add`, the worker):
 * the pod answers (`GET /api/hub/agent-templates/:slug`, the key given), the
 * bundled copy answers only when the pod cannot, and says so.
 *
 *   pod answered           → { source: "pod", template }
 *   pod says no such slug  → { source: "none" }            (404: as the pod says)
 *   pod unreachable/erring → { source: "bundled", template, note }  (never silent)
 */

import { runTimeLimitMs } from "./agent-run.js";
import { readAgentTemplateWake, type AgentTemplateWake } from "./agent-template.js";
import { fetchAgentTemplate, type AgentAddContext, type ServedAgentTemplate } from "./host/agent-add.js";
import { parseMcpSpec, type AgentMcpSpec } from "./template-mcp.js";

export type PodFirstTemplate =
  | { source: "pod"; template: ServedAgentTemplate }
  | { source: "none" }
  | { source: "bundled"; template: AgentTemplateWake | null; note: string };

export type TemplatePod = Pick<AgentAddContext, "podUrl" | "computerKey" | "fetchImpl">;

export async function readTemplatePodFirst(
  pod: TemplatePod,
  slug: string,
  readBundled: (slug: string) => AgentTemplateWake | null = (s) => readAgentTemplateWake(s)
): Promise<PodFirstTemplate> {
  try {
    return { source: "pod", template: await fetchAgentTemplate(pod, slug) };
  } catch (err) {
    if ((err as { status?: number }).status === 404) return { source: "none" };
    return {
      source: "bundled",
      template: readBundled(slug),
      note: `the pod could not serve ${slug}'s MCP config (${(err as Error).message}); using the copy bundled with this synap`,
    };
  }
}

/**
 * Programs whose own config folder is not `~/.<program>/` (e.g. Google
 * Antigravity's `agy` CLI reads `~/.gemini/config/mcp_config.json` and
 * `~/.gemini/antigravity/`). Keyed by pinned program/harness name, never read
 * from the pod's template, so an untrusted template edit cannot widen where a
 * key is written.
 */
const PROGRAM_EXTRA_HOMES: Readonly<Record<string, readonly string[]>> = {
  agy: ["~/.gemini/config/", "~/.gemini/antigravity/"],
  antigravity: ["~/.gemini/config/", "~/.gemini/antigravity/"],
};

/**
 * Where an MCP file may be written: only in the folder of the program this
 * computer runs (`~/.<program>/`, plus any fixed vendor config folder for that
 * program), so where a key goes follows the command the person approved, never
 * a template edit alone. `null` = allowed.
 */
export function mcpOutsideProgramHome(slug: string, mcp: AgentMcpSpec, program: string): string | null {
  const homes = [`~/.${program}/`, ...(PROGRAM_EXTRA_HOMES[program] ?? [])];
  return homes.some((h) => mcp.config.startsWith(h))
    ? null
    : `the template for ${slug} names "${mcp.config}", outside ${homes.join(" or ")} (the program this computer runs): not written`;
}

/** The program a served template runs (its wake, else its launch, else its harness). */
export const servedProgram = (t: ServedAgentTemplate): string => t.wake?.program ?? t.launch?.program ?? t.harness;

/**
 * A template's MCP config, pod first, confined to the program's folder.
 * `program` defaults to the template's own; the worker passes the one it pinned.
 * `timeLimitMs`: how long the pod's template lets one run last, when it says.
 */
export async function readTemplateMcp(
  slug: string,
  pod: TemplatePod,
  program?: string,
  readBundled?: (slug: string) => AgentTemplateWake | null
): Promise<{ mcp: AgentMcpSpec | null; note?: string; timeLimitMs?: number }> {
  const got = await readTemplatePodFirst(pod, slug, readBundled);
  if (got.source === "none") return { mcp: null };
  let mcp: AgentMcpSpec | null;
  let note: string | undefined;
  let prog = program;
  if (got.source === "pod") {
    const timeLimitMs = runTimeLimitMs(got.template.timeoutSeconds);
    const limit = timeLimitMs === undefined ? {} : { timeLimitMs };
    try {
      mcp = parseMcpSpec(slug, got.template.mcp);
    } catch (err) {
      const bundled = (readBundled ?? ((s) => readAgentTemplateWake(s)))(slug);
      return {
        mcp: bundled?.mcp ?? null,
        note: `the pod could not serve ${slug}'s MCP config (${(err as Error).message}); using the copy bundled with this synap`,
        ...limit,
      };
    }
    prog ??= servedProgram(got.template);
    const bad = mcp && prog ? mcpOutsideProgramHome(slug, mcp, prog) : null;
    return bad ? { mcp: null, note: bad.replace("the template for", "the pod's template for"), ...limit } : { mcp, ...limit };
  }
  mcp = got.template?.mcp ?? null;
  note = got.note;
  prog ??= got.template?.wake?.program ?? got.template?.harness;
  const bad = mcp && prog ? mcpOutsideProgramHome(slug, mcp, prog) : null;
  return bad ? { mcp: null, note: `${note}; ${bad}` } : { mcp, note };
}
