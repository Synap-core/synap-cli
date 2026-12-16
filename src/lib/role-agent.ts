/**
 * One agent with a JOB on this computer (plan "Computer once, agents inside"
 * rev 3, pod document 31470fd5, flow 2a and D8):
 *
 *   synap agents add claude-code --as "CRM worker"
 *   synap worker --agent crm-worker --runtime claude-code   (first run)
 *
 * The engine stays the agent's type (`agentType: "claude-code"`), the job is
 * its role (`role: "crm-worker"`, `roleLabel: "CRM worker"`).
 *
 * ONE AGENT PER PROGRAM PER COMPUTER (a pod with the `one-agent-per-program`
 * mark, backend 0530): the job is WORN by the engine's agent already on this
 * computer (its default when it has none, else one it can also be), never a
 * second agent. The CLI asks for the ENGINE with the job, `idempotent`, on the
 * engine's own instance and pending record: when this OS user's key for the
 * engine works, the pod mints nothing and that key is reused as is; only
 * when the engine has no live key here is one minted (the person approves
 * it). A live key this OS user does not hold is never replaced: the person
 * runs `synap connect <engine>` first. The pod says what it did with the job
 * (`role.state`), and only that is printed.
 *
 * An older pod (0395, `agent-seats` only): the job is another agent than the
 * engine's plain one, with its own key, permissions and history, minted with
 * THIS computer's key (the pod reads the computer and the OS user from it)
 * and approved on `/approve-agent/<keyId>`; its own pending record, so it
 * never resumes the plain agent's. Nothing else on the computer is re-keyed.
 *
 * A pod that does not know jobs is never asked (`pod-features.ts`): it would
 * ignore the role and mint for the plain agent, the one the person already
 * uses. A pod whose 0530 mark cannot be read is not asked either: asked the
 * 0395 way, a 0530 pod would re-key the engine's agent.
 *
 * Saved as the named agent `agents.<role>` (its key, its id, engine, job and
 * pod), which `synap worker --agent <role>` and `SYNAP_AGENT=<role>` read. It
 * is not written into the engine's own client config: the engine keeps that.
 */

import { log } from "../utils/logger.js";
import { addAgent, type AgentProfile } from "./agents-config.js";
import { parseAgentJob, type AgentJob } from "./agent-jobs.js";
import { deviceAgentsFor } from "./device-connect.js";
import { jobRefusal, podKeepsOneAgentPerProgram, podKnowsAgentSeats, type PodFeature } from "./pod-features.js";
import { fetchPodDuties, resolveDutyJob, type PodDuty } from "./agent-duties.js";
import type { SetupAgentRoleAnswer } from "./targets.js";

export interface RoleAgentPod {
  podUrl: string;
  /** THIS computer's key (`ensureComputerEnrolled`): the agent belongs to this computer. */
  computerKey: string;
  podName?: string;
}

export interface RoleAgentDeps {
  feature?: (podUrl: string) => Promise<PodFeature>;
  /** The pod's `one-agent-per-program` mark (0530); default its `/health`. */
  oneAgent?: (podUrl: string) => Promise<PodFeature>;
  provision?: typeof import("./targets.js").provisionAgentKey;
  save?: (name: string, profile: AgentProfile) => void;
  instanceId?: (surface: string) => string;
  /** The pod's duty catalog (`fetchPodDuties`); null = a pod without one. */
  duties?: (podUrl: string, apiKey: string) => Promise<PodDuty[] | null>;
}

export type RoleAgentOutcome =
  | {
      ok: true;
      name: string;
      agentUserId: string;
      keyId?: string;
      job: AgentJob;
      /** What was asked: the engine's agent wears the job (0530), or an agent of its own (0395). */
      mode: "wear" | "own-agent";
      /** What the pod did with the job (0530); absent when it said nothing. */
      role?: SetupAgentRoleAnswer;
    }
  | { ok: false; error: string };

const host = (podUrl: string): string => {
  try {
    return new URL(podUrl).host;
  } catch {
    return podUrl;
  }
};

/** Why `engine` + `--as <label>` cannot be asked, or the job. Pure. */
export function planRoleAgent(engine: string, label: string): { ok: true; job: AgentJob } | { ok: false; error: string } {
  if (deviceAgentsFor([engine]).length === 0) {
    return {
      ok: false,
      error: `"${engine}" is not an engine an agent with a job can run on: use one such as claude-code, codex or cursor.`,
    };
  }
  return parseAgentJob(label);
}

/**
 * Give the job to the agent (`engine`) on this computer: check the pod knows
 * jobs; on a 0530 pod the engine's agent wears it (its key reused when this
 * OS user holds a working one), else a new agent with the job; save it as
 * `agents.<role>`.
 */
export async function addRoleAgent(
  pod: RoleAgentPod,
  engine: string,
  job: AgentJob,
  scope: { workspaceId?: string } = {},
  deps: RoleAgentDeps = {}
): Promise<RoleAgentOutcome> {
  const feature = await (deps.feature ?? ((u: string) => podKnowsAgentSeats(u)))(pod.podUrl);
  const refusal = jobRefusal(feature, host(pod.podUrl));
  if (refusal) return { ok: false, error: refusal };

  // A duty of the pod's catalog, never free text (30 Nov 2026): `--as` names
  // it by slug or by name ("CRM keeper" is `crm-worker`), and the agent is
  // saved under the duty's slug. A pod without a catalog decides itself.
  const duties = await (deps.duties ?? fetchPodDuties)(pod.podUrl, pod.computerKey);
  if (duties) {
    const resolved = resolveDutyJob(job, duties);
    if (!resolved.ok) return resolved;
    job = resolved.job;
  }

  // One agent per program per computer (0530): asked of the ENGINE, the job
  // is worn by the agent already here. Unknown: not asked at all, since the
  // older way would re-key that agent on such a pod.
  const oneAgent = await (deps.oneAgent ?? ((u: string) => podKeepsOneAgentPerProgram(u)))(pod.podUrl);
  if (oneAgent === "unknown") {
    return {
      ok: false,
      error: `Could not tell whether ${host(pod.podUrl)} gives a job to the agent already on this computer (its /health did not answer). Nothing was asked; run this again.`,
    };
  }
  const worn = oneAgent === "yes";

  const targets = await import("./targets.js");
  const provision = deps.provision ?? targets.provisionAgentKey;
  const instanceId = deps.instanceId ?? (await import("./machine-instance.js")).machineInstanceId;

  let minted: Awaited<ReturnType<typeof provision>>;
  try {
    minted = await provision(
      pod.podUrl,
      pod.computerKey,
      engine,
      worn
        ? {
            // The engine's own record and instance: the key this OS user
            // holds for it is reused, nothing minted, nothing revoked.
            surfaceName: engine,
            instanceId: instanceId(engine),
            idempotent: true,
            // Never a fresh mint that revokes that key; the role always reaches the pod.
            wearJob: true,
            job,
          }
        : {
            // Its own pending record: a request for this job never resumes
            // the plain agent's, nor the other way round.
            surfaceName: `${engine}:${job.role}`,
            // The computer's instance for this engine: `synap agents list`
            // marks it as this computer, and the pod reads the seat from the
            // computer key.
            instanceId: instanceId(engine),
            job,
          }
    );
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  // The pod refused the job: nothing changed, so nothing is saved under it.
  if (minted.role?.state === "not_wearable") {
    return { ok: false, error: notWearableMessage(engine, minted.role) };
  }

  (deps.save ?? addAgent)(job.role, {
    podName: pod.podName ?? "default",
    podUrl: pod.podUrl,
    apiKey: minted.hubApiKey,
    agentUserId: minted.agentUserId,
    ...(minted.keyId ? { keyId: minted.keyId } : {}),
    agentType: engine,
    role: job.role,
    label: job.roleLabel ?? job.role,
    ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
    createdAt: new Date().toISOString(),
  });
  return {
    ok: true,
    name: job.role,
    agentUserId: minted.agentUserId,
    keyId: minted.keyId,
    job,
    mode: worn ? "wear" : "own-agent",
    ...(minted.role ? { role: minted.role } : {}),
  };
}

const notWearableMessage = (engine: string, role: SetupAgentRoleAnswer): string =>
  `The pod does not let ${engine} on this computer be ${role.label ?? role.slug}: nothing changed.`;

/**
 * The lines printed once the agent is added. Worn only when the POD says so
 * (`role.state`): a pod that did not say is never read as having given it.
 */
export function printRoleAgentAdded(
  job: AgentJob,
  engine: string,
  opts: { mode?: "wear" | "own-agent"; role?: SetupAgentRoleAnswer } = {}
): void {
  const role = opts.role;
  const name = role ? (role.label ?? role.slug) : (job.roleLabel ?? job.role);
  if (role?.state === "not_wearable") {
    log.error(notWearableMessage(engine, role));
    process.exitCode = 1;
    return;
  }
  if (role?.state === "worn" || role?.state === "already") {
    log.success(`${engine} on this computer is also ${name} now: the same agent, no new key.`);
  } else if (role?.state === "on_approval") {
    // It rode on the connection request, and the CLI returns only once the
    // person approved that (`provisionAgentKey` waits): given, with a new key.
    log.success(`${engine} on this computer is also ${name} now: given with the connection you approved.`);
  } else if (role?.state === "proposed") {
    log.info(`${engine} on this computer asked to also be ${name} (waiting for your approval).`);
    if (role.reviewUrl) log.dim(role.reviewUrl);
  } else if (opts.mode === "wear") {
    log.warn(`${engine} on this computer asked to also be ${name}; the pod did not confirm it.`);
  } else {
    log.success(`${name} (${engine}) is on this computer.`);
  }
  log.dim(`Run it:  synap worker --agent ${job.role}`);
  log.dim(`Or as it, once:  SYNAP_AGENT=${job.role} synap <command>`);
  log.dim("Its duty is shown on the pod; a duty never renames the agent.");
}

/**
 * `synap worker --agent <name>` with no saved key for `name`: what to do
 * (D8). With `--runtime`, the agent with that job is asked for on this
 * computer (approval on the person's phone), unless `--no-create`. Without
 * it, the line that would, and a stop, so a typo never files a request for
 * the wrong engine. Pure.
 */
export function workerFirstRunPlan(
  agent: string,
  opts: { runtime?: string; create?: boolean }
):
  | { kind: "create"; engine: string; job: AgentJob }
  | { kind: "stop"; message: string } {
  const job = parseAgentJob(agent);
  const addLine = `synap agents add ${opts.runtime ?? "claude-code"} --as "${agent}"`;
  if (!opts.runtime) {
    // Not a job's slug: nothing to suggest beyond the saved names.
    if (!job.ok || job.job.role !== agent) return { kind: "stop", message: "" };
    return {
      kind: "stop",
      message:
        `To add it on this computer: \`${addLine}\`, ` +
        `or \`synap worker --agent ${agent} --runtime <engine>\` to ask for it from here.`,
    };
  }
  if (!job.ok) return { kind: "stop", message: job.error };
  if (opts.create === false) {
    return { kind: "stop", message: `No saved agent named "${agent}" (--no-create). Add it with \`${addLine}\`.` };
  }
  const plan = planRoleAgent(opts.runtime, agent);
  if (!plan.ok) return { kind: "stop", message: plan.error };
  // The worker's name IS the job's slug: a label typed as --agent ("CRM worker") would save under another name.
  if (plan.job.role !== agent) {
    return { kind: "stop", message: `Name the agent by its job's slug: --agent ${plan.job.role}.` };
  }
  return { kind: "create", engine: opts.runtime, job: plan.job };
}

// ─── adopt: a key this seat already holds becomes the named agent ────────────

export interface AdoptDeps {
  /** The key this seat holds for `from` on `podUrl` (`getSurfaceAgentKey`). */
  heldKey: (from: string, podUrl: string) => { hubApiKey: string; agentUserId: string; keyId?: string } | null;
  /** The named agent already saved under `name`, if any. */
  existing: (name: string) => AgentProfile | null;
  keyState: (podUrl: string, key: string) => Promise<import("./key-state.js").KeyState>;
  save: (name: string, profile: AgentProfile) => void;
}

/**
 * `synap agents adopt <job>` (plan 31470fd5 §6, the devbox cutover): the key
 * this OS user already holds for an engine (`--from claude-code`) is saved as
 * the named agent `<job>`, so `synap worker --agent <job>` runs as it. Mints
 * nothing and revokes nothing: the agent keeps its id, history and key. Its
 * job on the pod is set by the person on the agent's page (the Job door).
 *
 * The engine's slot is left as it is: the client config that holds the same
 * key (Claude Code's) is not touched, and the next `synap init` on this seat
 * gives it its own plain agent.
 */
export async function adoptHeldKey(
  role: string,
  opts: { from: string; podUrl: string; podName?: string },
  deps: AdoptDeps
): Promise<{ ok: true; agentUserId: string; keyId?: string } | { ok: false; error: string }> {
  const job = parseAgentJob(role);
  if (!job.ok) return job;
  if (job.job.role !== role) return { ok: false, error: `Name the agent by its job's slug: synap agents adopt ${job.job.role}` };
  if (deps.existing(role)) {
    return { ok: false, error: `An agent named "${role}" is already saved on this computer: nothing to adopt.` };
  }
  const held = deps.heldKey(opts.from, opts.podUrl);
  if (!held) {
    return { ok: false, error: `This OS user holds no ${opts.from} key for ${host(opts.podUrl)}: nothing to adopt.` };
  }
  const state = await deps.keyState(opts.podUrl, held.hubApiKey);
  if (state.state !== "active") {
    return {
      ok: false,
      error:
        state.state === "unreachable"
          ? `Could not ask ${host(opts.podUrl)} whether the ${opts.from} key works (${state.error ?? "unreachable"}). Nothing changed.`
          : `The ${opts.from} key this OS user holds is ${state.state.replace(/_/g, " ")}: reconnect it before adopting it. Nothing changed.`,
    };
  }
  const keyId = held.keyId ?? state.keyId;
  deps.save(role, {
    podName: opts.podName ?? "default",
    podUrl: opts.podUrl,
    apiKey: held.hubApiKey,
    agentUserId: held.agentUserId,
    ...(keyId ? { keyId } : {}),
    agentType: state.agentType ?? opts.from,
    role,
    label: job.job.roleLabel ?? role,
    createdAt: new Date().toISOString(),
  });
  return { ok: true, agentUserId: held.agentUserId, keyId };
}
