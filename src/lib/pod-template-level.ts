/**
 * May this pod take the template copy this CLI carries?
 *
 * A template can name the lowest pod level it is made for (`meta.minPodLevel`).
 * The marketplace serves an older pod the last version made for it. An install
 * that sends the CLI's own BUNDLED copy goes past the marketplace, so the CLI has
 * to ask the pod itself, BEFORE it sends anything: an older pod takes any copy
 * without a word, skips the parts it does not know, and, on a space it already
 * has, can overwrite what the person changed there.
 *
 * The level is in the pod's public `GET /health` (`templateLevel`). A pod that
 * says none is level 1: every release before levels existed. A read that FAILED
 * is not "older": the CLI says it could not tell, and sends nothing either.
 */

import { getWorkspaceTemplate } from "@synap-core/workspace-templates";
import { podFetch } from "./pod-moved.js";

/** The level of a pod or a template that names none. */
const LEVEL_OF_SILENCE = 1;

/** The lowest pod level the bundled copy of `slug` is made for. */
export function bundledTemplateLevel(slug: string): number {
  const meta = getWorkspaceTemplate(slug)?.meta as { minPodLevel?: unknown } | undefined;
  return typeof meta?.minPodLevel === "number" ? meta.minPodLevel : LEVEL_OF_SILENCE;
}

/** The level a pod declares; "unknown" when its `/health` could not be read. Never throws. */
export async function readPodTemplateLevel(
  podUrl: string,
  deps: { fetch?: typeof fetch } = {}
): Promise<number | "unknown"> {
  const f = deps.fetch ?? podFetch;
  try {
    const res = await f(`${podUrl.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return "unknown";
    // An answer that is not JSON throws into the catch below: unknown, never "old".
    const body = (await res.json()) as { templateLevel?: unknown } | null;
    if (!body || typeof body !== "object") return "unknown";
    return typeof body.templateLevel === "number" ? body.templateLevel : LEVEL_OF_SILENCE;
  } catch {
    return "unknown";
  }
}

/** Why a copy that needs `needs` is not sent to a pod of `pod`; null when it may be. Pure. */
export function templateLevelRefusal(name: string, needs: number, pod: number | "unknown"): string | null {
  if (needs <= LEVEL_OF_SILENCE) return null;
  if (pod === "unknown")
    return `Could not tell whether your pod is new enough for ${name} (its /health did not answer). Nothing was sent; run this again.`;
  if (pod >= needs) return null;
  return (
    `Your pod is too old for this version of ${name}. Nothing was sent. ` +
    `Update your pod, then run this again; or install it from the Marketplace in your pod admin, which offers the version made for your pod.`
  );
}

/** The refusal for the bundled copy of `slug` on this pod, or null. Asks the pod only when the copy names a level. */
export async function bundledCopyRefusal(
  slug: string,
  name: string,
  podUrl: string,
  deps: { fetch?: typeof fetch; levelOf?: (slug: string) => number } = {}
): Promise<string | null> {
  const needs = (deps.levelOf ?? bundledTemplateLevel)(slug);
  if (needs <= LEVEL_OF_SILENCE) return null;
  return templateLevelRefusal(name, needs, await readPodTemplateLevel(podUrl, deps));
}
