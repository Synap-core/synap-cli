/**
 * Whether each agent saved on this computer has its program here, where the
 * waker's service looks for it. What `synap waker status` says, so "Claude
 * moved" is known before a task fails.
 *
 * The agent's template (read from the pod) names the program; nothing here
 * knows one. Only a program on the service's PATH counts: a folder it left
 * behind (`detect.homePaths`, e.g. `~/.claude`) says it ran here once, not
 * that it can start now.
 */

import type { ServedAgentTemplateLean } from "./host/agent-add.js";
import { findOnPath } from "./find-on-path.js";

/** An agent saved on this computer; `type` null = its saved entry names no program type. */
export interface SavedAgent {
  name: string;
  type: string | null;
}

export interface AgentProgram {
  /** The name it is saved under here. */
  agent: string;
  /** Its template on the pod, or null when the pod has none for its type. */
  template: string | null;
  /** The program that template names, or null when it names none. */
  program: string | null;
  /** null = cannot be told: no template, or a template that names no program. */
  found: boolean | null;
  path: string | null;
  /** One line for the person. */
  line: string;
}

export function agentPrograms(saved: readonly SavedAgent[], templates: readonly ServedAgentTemplateLean[], searchPath: string): AgentProgram[] {
  return saved.map(({ name, type }) => {
    const t = type === null ? undefined : templates.find((x) => x.harness === type || x.aliases.includes(type));
    if (!t) {
      return { agent: name, template: null, program: null, found: null, path: null, line: "your pod has no template for it, so its program is not known" };
    }
    // What starts it, else what tells it is installed. A name only: a path is never followed.
    const programs = (t.wake?.program ? [t.wake.program] : (t.detect?.bins ?? [])).filter((p) => /^[^/\\\s]+$/.test(p));
    if (programs.length === 0) {
      return { agent: name, template: t.slug, program: null, found: null, path: null, line: `the template of ${t.name} names no program to look for` };
    }
    for (const program of programs) {
      const at = findOnPath(program, searchPath, "/nonexistent");
      if (at) return { agent: name, template: t.slug, program, found: true, path: at, line: `${t.name} is here: ${at}` };
    }
    return {
      agent: name,
      template: t.slug,
      program: programs[0]!,
      found: false,
      path: null,
      line: `${t.name} was not found: the service looks for ${programs.join(", ")}. Install it, or run \`synap waker install\` from a terminal that finds it`,
    };
  });
}
