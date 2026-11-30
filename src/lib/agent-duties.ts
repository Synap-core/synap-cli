/**
 * An agent's DUTY — what it is for (founder decisions of 30 Nov 2026, pod
 * proposal 76e083c6): chosen from the pod's duty catalog, never free text.
 * "Duty" is the word people read; the wire keeps `role` (a slug,
 * "crm-worker"), so `--as` stays the flag and `--duty` is its alias.
 *
 * The pod lists its duties (`agentUsers.duties`): the official ones
 * (Developer, Reviewer, CRM keeper, Researcher, Editor, Media renderer) and
 * the pod's own. `--as` accepts a duty's slug or its name ("CRM keeper" is
 * `crm-worker`); anything else is refused here, with the list, before a
 * request is sent. A pod older than the catalog answers no list: the value
 * goes as before, and that pod decides.
 *
 * The matching mirrors `findAgentDuty` (@synap-core/types/agents,
 * synap-backend packages/types/src/agents/duties.ts): slug, name in any
 * case, or name written as a slug. Never looser.
 */

import { agentRoleSlug, type AgentJob } from "./agent-jobs.js";

/** One duty as the pod serves it. */
export interface PodDuty {
  slug: string;
  label: string;
  /** Its one sentence; null = the pod still needs one. */
  sentence: string | null;
  skills: string[];
  writeMode: "ask-first" | "create-with-undo" | null;
  worker: boolean;
  source: "official" | "pod";
}

/** The duty a value names, or null. Pure. */
export function findDuty(value: string, duties: readonly PodDuty[]): PodDuty | null {
  const v = value.trim();
  if (!v) return null;
  const bySlug = duties.find((d) => d.slug === v);
  if (bySlug) return bySlug;
  const lower = v.toLowerCase();
  const byLabel = duties.find((d) => d.label.trim().toLowerCase() === lower);
  if (byLabel) return byLabel;
  const asSlug = agentRoleSlug(v);
  if (!asSlug) return null;
  return duties.find((d) => d.slug === asSlug) ?? duties.find((d) => agentRoleSlug(d.label) === asSlug) ?? null;
}

/** The refusal of a value the pod does not list: the list, and how to add one. */
export function unknownDutyLine(value: string, duties: readonly PodDuty[]): string {
  const known = duties.map((d) => `${d.slug} (${d.label})`).join(", ");
  return (
    `"${value}" is not a duty on this pod. ` +
    (known ? `Its duties: ${known}. ` : "It has no duties yet. ") +
    `Leave --as out for the engine's own agent, or add one: synap agents duties add "<name>" --sentence "<what it does>".`
  );
}

/**
 * The job `--as` asks for, resolved against the pod's duties: the duty's
 * slug (the name the agent is saved under) and its name. Pure.
 */
export function resolveDutyJob(
  job: AgentJob,
  duties: readonly PodDuty[]
): { ok: true; job: AgentJob; duty: PodDuty } | { ok: false; error: string } {
  const typed = job.roleLabel ?? job.role;
  const duty = duties.find((d) => d.slug === job.role) ?? findDuty(typed, duties);
  if (!duty) return { ok: false, error: unknownDutyLine(typed, duties) };
  return { ok: true, job: { role: duty.slug, roleLabel: duty.label }, duty };
}

/** A tRPC answer, plain or superjson-wrapped (`{ json: … }`). */
function unwrap<T>(data: unknown): T | undefined {
  return data && typeof data === "object" && !Array.isArray(data) && "json" in data
    ? ((data as { json?: T }).json as T | undefined)
    : (data as T | undefined);
}

/**
 * The pod's duties, read with `apiKey`; null when the pod has no catalog
 * (older than duties) or cannot be read — the caller then sends the value
 * as before and the pod decides.
 */
export async function fetchPodDuties(podUrl: string, apiKey: string): Promise<PodDuty[] | null> {
  try {
    const res = await fetch(`${podUrl}/trpc/agentUsers.duties`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: { data?: unknown } };
    const value = unwrap<{ duties?: PodDuty[] }>(body.result?.data);
    return Array.isArray(value?.duties) ? value.duties : null;
  } catch {
    // empty-ok: `null` = "the pod named no list", which the caller treats as unknown: it sends the value as before and the pod decides (never "no duties")
    return null;
  }
}

/** The lines `synap agents duties` prints: one per duty, General first. Pure. */
export function dutyListLines(duties: readonly PodDuty[]): string[] {
  const effects = (d: PodDuty): string =>
    [
      d.skills.length ? `loads ${d.skills.length} skill${d.skills.length === 1 ? "" : "s"}` : null,
      d.writeMode === "ask-first" ? "asks first" : d.writeMode === "create-with-undo" ? "creates with undo" : null,
      d.worker ? "runs as a worker" : null,
      d.source === "pod" ? "this pod's" : null,
    ]
      .filter(Boolean)
      .join(" · ");
  return [
    `general  General — does whatever you hand it; the engine's own agent (leave --as out).`,
    ...duties.map((d) => {
      const fx = effects(d);
      return `${d.slug}  ${d.label} — ${d.sentence ?? "no sentence yet"}${fx ? `  [${fx}]` : ""}`;
    }),
  ];
}
