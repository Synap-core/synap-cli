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
 * Where an MCP file may be written: only in the folder of the program this
 * computer runs (`~/.<program>/`), so where a key goes follows the command the
 * person approved, never a template edit alone. `null` = allowed.
 */
export function mcpOutsideProgramHome(slug: string, mcp: AgentMcpSpec, program: string): string | null {
  return mcp.config.startsWith(`~/.${program}/`)
    ? null
    : `the template for ${slug} names "${mcp.config}", outside ~/.${program}/ (the program this computer runs): not written`;
}

/** The program a served template runs (its wake, else its launch, else its harness). */
export const servedProgram = (t: ServedAgentTemplate): string => t.wake?.program ?? t.launch?.program ?? t.harness;

/**
 * A template's MCP config, pod first, confined to the program's folder.
 * `program` defaults to the template's own; the worker passes the one it pinned.
 */
export async function readTemplateMcp(
  slug: string,
  pod: TemplatePod,
  program?: string,
  readBundled?: (slug: string) => AgentTemplateWake | null
): Promise<{ mcp: AgentMcpSpec | null; note?: string }> {
  const got = await readTemplatePodFirst(pod, slug, readBundled);
  if (got.source === "none") return { mcp: null };
  let mcp: AgentMcpSpec | null;
  let note: string | undefined;
  let prog = program;
  if (got.source === "pod") {
    try {
      mcp = parseMcpSpec(slug, got.template.mcp);
    } catch (err) {
      const bundled = (readBundled ?? ((s) => readAgentTemplateWake(s)))(slug);
      return {
        mcp: bundled?.mcp ?? null,
        note: `the pod could not serve ${slug}'s MCP config (${(err as Error).message}); using the copy bundled with this synap`,
      };
    }
    prog ??= servedProgram(got.template);
    const bad = mcp && prog ? mcpOutsideProgramHome(slug, mcp, prog) : null;
    return bad ? { mcp: null, note: bad.replace("the template for", "the pod's template for") } : { mcp };
  }
  mcp = got.template?.mcp ?? null;
  note = got.note;
  prog ??= got.template?.wake?.program ?? got.template?.harness;
  const bad = mcp && prog ? mcpOutsideProgramHome(slug, mcp, prog) : null;
  return bad ? { mcp: null, note: `${note}; ${bad}` } : { mcp, note };
}
