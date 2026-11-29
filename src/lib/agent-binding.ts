/**
 * An agent runs on ONE computer (decision 59c75aab): which computer an agent's
 * key belongs to, and putting an agent with none onto this one.
 *
 * Why (founder, 29 Nov 2026): the worker enrolled its computer but never
 * looked at its own agent, so an agent made from a person's key (no computer)
 * kept running with no computer, and an agent whose key was COPIED from
 * another computer ran here as that other computer's agent. Both read as
 * duplicate agents and wrong keys on the pod.
 *
 * The pod answers "who holds this key, on which computer" at `GET /users/me`
 * (`principal.hostUserId`, `principal.hostName`). An older pod sends no
 * `principal`: the answer is then "unknown", never a guess.
 */

import type { FetchLike } from "./key-state.js";
import { RESERVED_AGENT_TYPES } from "./pod.js";
import { agentTemplateFor } from "./agent-template.js";
import { computerProfileFor } from "./device-connect.js";

/**
 * Agent types that are NOT a program on this computer, though the CLI knows
 * them: a cloud app (ChatGPT, generic MCP), a service bridge deployed on a
 * server (Discord, Proton, Open WebUI), and the CLI's internal types.
 */
const NOT_ON_A_COMPUTER: ReadonlySet<string> = new Set([
  "chatgpt",
  "chatgpt-oauth",
  "generic",
  "openwebui",
  "discord",
  "proton",
  "cli",
  "memory",
  "openclaw",
]);

/**
 * An AI program that runs ON this computer (an engine: a client's type, or
 * the type an installed agent template names), so its key is minted with
 * this computer's key once the computer is enrolled. Pure but for the
 * installed catalog read.
 */
export function runsOnThisComputer(agentType: string): boolean {
  if (NOT_ON_A_COMPUTER.has(agentType)) return false;
  return RESERVED_AGENT_TYPES.has(agentType) || agentTemplateFor(agentType) !== null;
}

export interface EnrolledComputer {
  computerKey: string;
  /** The computer's id on the pod, as saved at enrolment ("" on an older profile). */
  computerId: string;
}

type SavedProfile = { config: { podUrl: string; credential?: string; hubApiKey: string; agentUserId?: string } };

/** This computer's own key for `podUrl` (the enrolled profile, `computerProfileFor`), or null. */
export function thisComputerOn(podUrl: string, profiles: SavedProfile[]): EnrolledComputer | null {
  const p = computerProfileFor(podUrl, profiles);
  if (!p?.config.hubApiKey) return null;
  return { computerKey: p.config.hubApiKey, computerId: p.config.agentUserId ?? "" };
}

/**
 * This computer's own key for `podUrl` when the computer is enrolled there
 * and `agentType` is a program on it; otherwise null (the caller's key mints).
 */
export function enrolledComputerFor(podUrl: string, agentType: string, profiles: SavedProfile[]): EnrolledComputer | null {
  return runsOnThisComputer(agentType) ? thisComputerOn(podUrl, profiles) : null;
}

/** The computer's id: the one saved at enrolment, else the pod's answer for its key; null when neither says. */
export async function computerIdOf(
  podUrl: string,
  computer: EnrolledComputer,
  deps: { fetch?: FetchLike } = {}
): Promise<string | null> {
  if (computer.computerId) return computer.computerId;
  const p = await readKeyPrincipal(podUrl, computer.computerKey, deps);
  return p && p !== "unreachable" && p.kind === "machine" ? p.id : null;
}

/** Who holds a key, as `GET /api/hub/users/me` says (`principal`). */
export interface KeyPrincipal {
  id: string;
  kind: "human" | "agent" | "machine" | "app" | "service";
  name: string | null;
  /** The computer it runs on (itself for a computer); null = no computer. */
  hostUserId: string | null;
  hostName: string | null;
}

/** The principal, `null` when the pod does not say (older pod), or `unreachable`. Never throws. */
export async function readKeyPrincipal(
  podUrl: string,
  key: string,
  deps: { fetch?: FetchLike; timeoutMs?: number } = {}
): Promise<KeyPrincipal | null | "unreachable"> {
  const f = deps.fetch ?? fetch;
  let res: Response;
  try {
    res = await f(`${podUrl.replace(/\/+$/, "")}/api/hub/users/me`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
    });
  } catch {
    return "unreachable";
  }
  if (!res.ok) return "unreachable";
  // empty-ok: an unreadable body is reported as `null` = "the pod did not say", which every caller treats as unknown, never as "no computer"
  const body = (await res.json().catch(() => null)) as { principal?: Partial<KeyPrincipal> | null } | null;
  const p = body?.principal;
  if (!p || typeof p.id !== "string" || typeof p.kind !== "string") return null;
  return {
    id: p.id,
    kind: p.kind as KeyPrincipal["kind"],
    name: p.name ?? null,
    hostUserId: p.hostUserId ?? null,
    hostName: p.hostName ?? null,
  };
}

/**
 * Where an agent key's agent runs, seen from this computer:
 *   here      — on this computer
 *   none      — on no computer (made from a person's key)
 *   elsewhere — on another computer (the key was copied from there)
 *   unknown   — the pod did not say (older pod, unreachable, not an agent key)
 */
export type AgentHost = "here" | "none" | "elsewhere" | "unknown";

export function hostOf(principal: KeyPrincipal | null | "unreachable", computerId: string | null | undefined): AgentHost {
  if (!principal || principal === "unreachable" || !computerId) return "unknown";
  if (principal.kind !== "agent") return "unknown";
  if (!principal.hostUserId) return "none";
  return principal.hostUserId === computerId ? "here" : "elsewhere";
}

// ─── the move door (backend lane feat/agents-move-to-computer) ───────────────

/**
 * The pod door that puts an agent with no computer onto the CALLING computer
 * (synap-backend `rest/computer-agents.ts`): `POST /computers/me/agents/move`
 * `{ agentUserId }` → 200 `{ agent: { moved, computer: { id, name } } }`.
 * Called with the computer's own key: the pod reads the computer from the key
 * and never from the body. Its refusals carry a `code` (`NOT_FOUND`,
 * `ALREADY_ON_A_COMPUTER`, `TAKEN` + `holder`…); a 404 without one is a pod
 * that has no such door yet: the worker says so once and goes on.
 */
export const MOVE_TO_COMPUTER_PATH = "/api/hub/computers/me/agents/move";

export type MoveOutcome =
  | { kind: "moved"; computerName?: string }
  /** 404 without a code: this pod has no move door yet. */
  | { kind: "unsupported" }
  | { kind: "refused"; status: number; code?: string; error?: string; holder?: string | null }
  | { kind: "unreachable"; error: string };

/** Ask the pod to put `agentUserId` on the computer whose key is `computerKey`. Never throws. */
export async function moveAgentToComputer(
  podUrl: string,
  computerKey: string,
  agentUserId: string,
  deps: { fetch?: FetchLike; timeoutMs?: number } = {}
): Promise<MoveOutcome> {
  const f = deps.fetch ?? fetch;
  let res: Response;
  try {
    res = await f(`${podUrl.replace(/\/+$/, "")}${MOVE_TO_COMPUTER_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${computerKey}` },
      body: JSON.stringify({ agentUserId }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000),
    });
  } catch (err) {
    return { kind: "unreachable", error: (err as Error).message };
  }
  // empty-ok: the HTTP status still decides (moved, unsupported, refused); an unreadable body only drops the pod's detail
  const body = (await res.json().catch(() => null)) as {
    agent?: { computer?: { name?: string } };
    code?: string;
    error?: string;
    holder?: { name?: string | null; agentUserId?: string };
  } | null;
  // The door's own refusals carry a `code`; a bare 404 is a pod without the door.
  if (res.status === 404 && !body?.code) return { kind: "unsupported" };
  if (res.ok) return { kind: "moved", ...(body?.agent?.computer?.name ? { computerName: body.agent.computer.name } : {}) };
  return {
    kind: "refused",
    status: res.status,
    ...(body?.code ? { code: body.code } : {}),
    ...(body?.error ? { error: body.error } : {}),
    ...(body?.holder ? { holder: body.holder.name ?? body.holder.agentUserId ?? null } : {}),
  };
}

// ─── the worker's check ──────────────────────────────────────────────────────

export type BindingOutcome =
  | { kind: "here"; line?: undefined }
  | { kind: "moved"; line: string }
  /** Nothing to do, or nothing could be done: one line, and the worker goes on. */
  | { kind: "note"; line: string }
  /** A copied key: the worker must not run. */
  | { kind: "elsewhere"; message: string };

/**
 * After the computer is enrolled: is the worker's agent on THIS computer?
 *   - on this computer → nothing to say;
 *   - on no computer → ask the pod to move it here (the move door);
 *   - on another computer → a copied key: refuse, naming both computers;
 *   - the pod does not say → one line, go on (an older pod).
 */
export async function checkAgentBinding(args: {
  podUrl: string;
  agent: string;
  agentKey: string;
  computerKey: string;
  /** What to print for this computer when the pod names none. */
  computerName?: string | null;
  fetch?: FetchLike;
}): Promise<BindingOutcome> {
  const deps = { fetch: args.fetch };
  const [self, computer] = await Promise.all([
    readKeyPrincipal(args.podUrl, args.agentKey, deps),
    readKeyPrincipal(args.podUrl, args.computerKey, deps),
  ]);
  if (self === "unreachable" || computer === "unreachable")
    return { kind: "note", line: `could not ask the pod which computer ${args.agent} runs on; going on` };
  if (!self || !computer)
    return { kind: "note", line: `this pod does not say which computer ${args.agent} runs on (it needs an update); going on` };
  // The worker runs with a person's or a computer's own key: no agent to bind.
  if (self.kind !== "agent") return { kind: "here" };
  const here = computer.name ?? args.computerName ?? "this computer";
  const host = hostOf(self, computer.id);
  if (host === "here") return { kind: "here" };
  if (host === "elsewhere") {
    const there = self.hostName ?? self.hostUserId ?? "another computer";
    return {
      kind: "elsewhere",
      message: [
        `${args.agent} is the agent of ${there}, not of ${here}: its key was copied from ${there}.`,
        `Running it here would make ${there}'s agent do this computer's work. Nothing was started.`,
        `Run it on ${there}, or give ${here} its own ${args.agent}: \`synap agents remove ${args.agent}\`, then \`synap worker --agent ${args.agent} --runtime <engine>\`.`,
      ].join("\n"),
    };
  }
  // On no computer: put it on this one.
  const moved = await moveAgentToComputer(args.podUrl, args.computerKey, self.id, deps);
  switch (moved.kind) {
    case "moved":
      return { kind: "moved", line: `${args.agent} ran on no computer; it now runs on ${moved.computerName ?? here}` };
    case "unsupported":
      return {
        kind: "note",
        line: `${args.agent} runs on no computer, and this pod cannot move it to ${here} yet (it needs an update); going on`,
      };
    case "refused":
      // TAKEN: this computer already has its own agent of that engine, so this one is the duplicate.
      if (moved.code === "TAKEN")
        return {
          kind: "note",
          line: `${args.agent} runs on no computer, and ${here} already has its own${moved.holder ? ` (${moved.holder})` : ""}: this one is a duplicate. Run the worker as ${here}'s own agent; going on`,
        };
      return {
        kind: "note",
        line: `${args.agent} runs on no computer; the pod refused to move it to ${here} (HTTP ${moved.status}${moved.code ? ` ${moved.code}` : ""}${moved.error ? `: ${moved.error}` : ""}); going on`,
      };
    case "unreachable":
      return { kind: "note", line: `${args.agent} runs on no computer; could not ask the pod to move it to ${here} (${moved.error}); going on` };
  }
}
