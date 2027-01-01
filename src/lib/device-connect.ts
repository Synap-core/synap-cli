/**
 * Connect THIS computer to a pod — the pod-side device flow (RFC 8628,
 * MACHINE-IDENTITY-PLAN §4). The only way `synap init` and `synap login` get a
 * credential for a pod, on self-hosted and managed pods alike.
 *
 *   1. POST {pod}/api/hub/setup/device        → a user code + where to enter it
 *   2. the person opens the link on any device, signs in to the pod, approves
 *      the computer and the agents it asked for (one decision)
 *   3. POST {pod}/api/hub/setup/device/token  → 400 RFC 8628 errors until then,
 *      then ONCE: the computer's key + one key per approved agent
 *
 * The computer gets its OWN governed principal ("devbox"); each agent is a
 * distinct agent on that computer ("Claude Code on devbox"). Nothing here needs
 * a Synap account session, a browser on this machine, or a loopback port.
 */

import os from "os";
import chalk from "chalk";
import { log } from "../utils/logger.js";
import type { AgentJob } from "./agent-jobs.js";
import type { HeldKey } from "./held-keys.js";

/**
 * The agent types the device door accepts (`SURFACE_AGENT_TYPES`,
 * synap-backend `routers/hub-protocol/rest/setup.ts`). A mirror: the CLI does
 * not depend on the backend package. A type outside it would 400 the whole
 * request, so it is filtered out before asking.
 */
export const DEVICE_AGENT_TYPES = [
  "claude-code",
  "claude-desktop",
  "cursor",
  "raycast",
  "codex",
  "openwebui",
  "discord",
  "proton",
  "generic",
] as const;
export type DeviceAgentType = (typeof DEVICE_AGENT_TYPES)[number];

/** The pod's cap on agents per request (`DEVICE_MAX_AGENTS`). */
export const DEVICE_MAX_AGENTS = 8;

/** The agents of `targets` the device door can approve, deduped, capped. */
export function deviceAgentsFor(targets: readonly string[]): DeviceAgentType[] {
  const ok = targets.filter((t): t is DeviceAgentType =>
    (DEVICE_AGENT_TYPES as readonly string[]).includes(t)
  );
  return [...new Set(ok)].slice(0, DEVICE_MAX_AGENTS);
}

export interface DeviceKey {
  apiKey: string;
  keyId: string;
  /** ISO time the key stops working, or null when it never expires. */
  expiresAt: string | null;
}

export interface DeviceGrant {
  computer: DeviceKey & { id: string; name: string };
  agents: Array<
    DeviceKey & {
      agentType: string;
      agentUserId: string;
      name: string;
      displayName: string;
      /**
       * Its job (null = the engine's plain agent) and its OS user, from a pod
       * that knows agents inside a computer (0395). Absent from an older pod:
       * it made the engine's plain agent, whatever job was asked.
       */
      role?: string | null;
      seat?: string | null;
      /** What approving did to it (0395). */
      action?: "added" | "reconnected";
      /**
       * Further jobs asked of this SAME engine that were not given (0530: one
       * agent per program per computer; the person gives one on the agent's
       * page). Absent from an older pod.
       */
      notWorn?: Array<{ role: string; roleLabel: string | null }>;
    }
  >;
}

/** One warning per job a device approval did not give (0530 `notWorn`). Pure. */
export function deviceNotWornLines(grant: Pick<DeviceGrant, "agents">): string[] {
  return grant.agents.flatMap((a) =>
    (a.notWorn ?? []).map(
      (n) =>
        `${a.agentType} was not also given ${n.roleLabel ?? n.role}: one agent per program on a computer — give it on its page.`
    )
  );
}

/** Print what a device approval did not give, after the agents it connected. */
export function printDeviceNotWorn(grant: Pick<DeviceGrant, "agents">): void {
  for (const line of deviceNotWornLines(grant)) log.warn(line);
}

/** What the device request says about this OS user (plan 31470fd5 §3, flow 3). */
export interface DeviceSeatEvidence {
  /** The OS user and its id (`thisSeat`); null when the OS names none. */
  seat: { seat: string; seatId: string } | null;
  /** The keys this OS user keeps for the pod, ids only (`collectHeldKeys`). */
  held: readonly HeldKey[];
}

/**
 * The body of `POST /setup/device`. Pure.
 *
 * `evidence` null = the pod does not know agents inside a computer (no
 * `agent-seats` mark, `pod-features.ts`): the body is TODAY's,
 * byte for byte, `{clientName, hostname, platform, agents}`, and `jobs` are
 * never sent (the caller refuses a job first). With evidence, the 0395 fields
 * follow, each only when it has something to say: `seat` + `seatId`, `rows`
 * (only when an engine has a job; an engine without one stays a plain row on
 * the pod), and `held` (key ids only, never a secret).
 */
export function buildDeviceRequestBody(opts: {
  clientName?: string;
  hostname: string;
  platform: string;
  agents: readonly string[];
  /** A job per engine (`--as`); engines without one stay plain. */
  jobs?: Readonly<Partial<Record<string, AgentJob>>>;
  evidence: DeviceSeatEvidence | null;
}): Record<string, unknown> {
  const agents = deviceAgentsFor(opts.agents);
  const today = {
    clientName: opts.clientName ?? "Synap CLI",
    // The RAW hostname, never the keys' display label (no `.local`, SYNAP_COMPUTER_NAME):
    // the pod offers "reuse this computer" only on exact equality with the hostname an
    // enrolled computer asked under (`agentMetadata->>'hostname'`, machine-connect.ts).
    // The create door takes no display name; the person names the computer on approval.
    // The keys' label is `normalizeComputerName` of this same hostname (machine-instance.ts),
    // and the pod applies that rule to both when it matches a key to this computer.
    hostname: opts.hostname.slice(0, 253) || "computer",
    platform: opts.platform,
    agents,
  };
  const evidence = opts.evidence;
  if (!evidence) return today;
  const rows = agents
    .filter((a) => opts.jobs?.[a])
    .map((a) => {
      const job = opts.jobs![a]!;
      return { agentType: a, role: job.role, ...(job.roleLabel ? { roleLabel: job.roleLabel } : {}) };
    });
  return {
    ...today,
    ...(evidence.seat ? { seat: evidence.seat.seat, seatId: evidence.seat.seatId } : {}),
    ...(rows.length ? { rows } : {}),
    ...(evidence.held.length ? { held: evidence.held.map((h) => ({ ...h })) } : {}),
  };
}

/** This OS user's seat and the keys it holds for `podUrl`. Never throws. */
export async function gatherSeatEvidence(podUrl: string): Promise<DeviceSeatEvidence> {
  const { thisSeat } = await import("./machine-instance.js");
  const { collectHeldKeys } = await import("./held-keys.js");
  let seat: DeviceSeatEvidence["seat"] = null;
  try {
    seat = thisSeat();
  } catch {
    seat = null;
  }
  return { seat, held: await collectHeldKeys(podUrl).catch(() => []) };
}

export type DeviceConnectOutcome =
  | { status: "approved"; grant: DeviceGrant }
  | { status: "denied"; message: string }
  | { status: "expired"; message: string };

/** The pod could not start a request (an older pod has no device door: 404). */
export class DeviceStartError extends Error {
  constructor(
    readonly status: number | null,
    message: string
  ) {
    super(message);
    this.name = "DeviceStartError";
  }
}

/** A job (`--as`) was asked of a pod that cannot honour it: nothing was sent. */
export class DeviceJobRefusedError extends DeviceStartError {
  constructor(message: string) {
    super(null, message);
    this.name = "DeviceJobRefusedError";
  }
}

interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

export interface DeviceConnectDeps {
  /** Shows the code and the link in place of this terminal. */
  onCode?: (c: { userCode: string; url: string; expiresIn: number }) => void;
  /** Terminal QR renderer; default the one Relay pairing uses. */
  renderQr?: (text: string) => Promise<string>;
  /** Shared poll loop; injectable so a test can shrink the clock. */
  poll?: typeof import("./approval-poll.js").pollForApproval;
  /** Multiply every server interval/expiry (tests only). Default 1. */
  timeScale?: number;
  /** Whether the pod knows seats and jobs; default its `/health` mark (`pod-features.ts`). */
  podFeature?: (podUrl: string) => Promise<import("./pod-features.js").PodFeature>;
}

const podHost = (podUrl: string): string => {
  try {
    return new URL(podUrl).host;
  } catch {
    return podUrl;
  }
};

/**
 * The instruction comes FIRST and stays on screen: on a headless box (SSH)
 * there is no browser to open — the person uses their phone or laptop.
 */
async function showDeviceCode(auth: DeviceAuthorization, host: string, deps: DeviceConnectDeps): Promise<void> {
  log.blank();
  console.log(
    `  Open ${chalk.cyan.bold(auth.verification_uri)} on any device and enter ${chalk.bold(auth.user_code)}`
  );
  if (auth.verification_uri_complete) {
    log.dim(`Or open: ${auth.verification_uri_complete}`);
    try {
      const qr = await (deps.renderQr ?? (await import("./pair-link.js")).renderTerminalQr)(
        auth.verification_uri_complete
      );
      console.log("\n" + qr);
    } catch {
      // The link above is enough; a QR is a convenience.
    }
  }
  const minutes = Math.max(1, Math.round(auth.expires_in / 60));
  log.dim(`Waiting for you to approve this computer on ${host} (the code lasts ${minutes} min)…`);
}

/**
 * Ask the pod to connect this computer, show the person where to approve it,
 * and wait — honouring the pod's `interval` and `slow_down` — until it is
 * approved, denied, or the code expires. Throws `DeviceStartError` only when
 * the request could not be started at all.
 */
export async function deviceConnect(
  podUrl: string,
  opts: {
    agents: readonly string[];
    clientName?: string;
    hostname?: string;
    platform?: string;
    /** A job per engine (`synap init --as`). */
    jobs?: Readonly<Partial<Record<string, AgentJob>>>;
    /** This OS user's seat and held keys; default read from this machine (only for a pod that knows seats). */
    evidence?: DeviceSeatEvidence;
  },
  deps: DeviceConnectDeps = {}
): Promise<DeviceConnectOutcome> {
  const base = podUrl.replace(/\/+$/, "");
  const scale = deps.timeScale ?? 1;
  const host = podHost(base);
  // Asked BEFORE the request: an older pod gets today's body, and a job it
  // cannot honour is refused here, never sent (it would land on the plain agent).
  const features = await import("./pod-features.js");
  const feature = await (deps.podFeature ?? ((u: string) => features.podKnowsAgentSeats(u)))(base);
  const wantsJob = deviceAgentsFor(opts.agents).some((a) => opts.jobs?.[a]);
  if (wantsJob) {
    const refusal = features.jobRefusal(feature, host);
    if (refusal) throw new DeviceJobRefusedError(refusal);
  }
  const evidence = feature === "yes" ? (opts.evidence ?? (await gatherSeatEvidence(base))) : null;

  let res: Response;
  try {
    res = await fetch(`${base}/api/hub/setup/device`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildDeviceRequestBody({
          clientName: opts.clientName,
          hostname: opts.hostname ?? os.hostname(),
          platform: opts.platform ?? process.platform,
          agents: opts.agents,
          jobs: opts.jobs,
          evidence,
        })
      ),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new DeviceStartError(null, `Could not reach ${host}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error_description?: string } | null;
    throw new DeviceStartError(
      res.status,
      res.status === 404
        ? `${host} cannot connect a computer yet (it needs an update).`
        : `${host} could not start the request (HTTP ${res.status})${body?.error_description ? `: ${body.error_description}` : "."}`
    );
  }
  const auth = (await res.json()) as DeviceAuthorization;

  if (deps.onCode) {
    deps.onCode({ userCode: auth.user_code, url: auth.verification_uri_complete ?? auth.verification_uri, expiresIn: auth.expires_in });
  } else await showDeviceCode(auth, host, deps);

  const poll = deps.poll ?? (await import("./approval-poll.js")).pollForApproval;
  let lastError: string | undefined;
  try {
    const grant = await poll<DeviceGrant>({
      url: `${base}/api/hub/setup/device/token`,
      method: "POST",
      body: JSON.stringify({ device_code: auth.device_code }),
      readErrorBodies: true,
      intervalMs: (auth.interval ?? 5) * 1000 * scale,
      timeoutMs: auth.expires_in * 1000 * scale,
      isApproved: (d) => typeof (d as { access_token?: unknown }).access_token === "string",
      isRejected: (d) => {
        const e = (d as { error?: string }).error;
        if (e === "access_denied" || e === "expired_token" || e === "invalid_grant") {
          lastError = e;
          return true;
        }
        return false;
      },
      // RFC 8628 §3.5: slow_down adds to the interval for the rest of the wait.
      nextIntervalMs: (d, current) => {
        const body = d as { error?: string; interval?: number };
        if (body.error !== "slow_down") return current;
        return typeof body.interval === "number" ? body.interval * 1000 * scale : current + 5000 * scale;
      },
      onApproved: (d) => {
        const b = d as { computer: DeviceGrant["computer"]; agents?: DeviceGrant["agents"] };
        return { computer: b.computer, agents: b.agents ?? [] };
      },
    });
    return { status: "approved", grant };
  } catch {
    if (lastError === "access_denied") return { status: "denied", message: `Denied on ${host}.` };
    return { status: "expired", message: "Code expired — run again." };
  }
}

/** Renew a computer key this close to (or past) its expiry. */
export const COMPUTER_KEY_RENEW_DAYS = 7;

/**
 * True when a saved computer key expires within `COMPUTER_KEY_RENEW_DAYS`, or
 * already has. A credential with no recorded expiry (a pasted key, an old
 * operator key) is never "due": nothing says it expires.
 */
export function computerKeyNeedsRenewal(
  config: { keyExpiresAt?: string | null },
  now: number = Date.now()
): boolean {
  if (!config.keyExpiresAt) return false;
  const at = Date.parse(config.keyExpiresAt);
  if (Number.isNaN(at)) return false;
  return at - now < COMPUTER_KEY_RENEW_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Keep what the device flow returned, once, where each reader already looks:
 *   - the computer's key → the pod profile `name` (it IS the CLI's identity
 *     for this pod now), with its expiry so it can be renewed in time;
 *   - each agent's key → the surface key store (`agentKeys`) AND the
 *     pre-approved slot its installer takes from, so `synap connect`'s own
 *     installer writes it into Claude Code / Codex / Cursor instead of minting.
 * Fields of an existing profile (label, podId) are kept.
 */
export async function saveDeviceGrant(
  podUrl: string,
  grant: DeviceGrant,
  profile: { name: string; podId?: string }
): Promise<import("./pod.js").LocalPodConfig> {
  const pod = await import("./pod.js");
  const { presetApprovedKey } = await import("./batch-approval.js");
  const prior = pod.listPodProfiles().find((p) => p.name === profile.name)?.config;
  const podId = profile.podId ?? prior?.podId;
  const config: import("./pod.js").LocalPodConfig = {
    ...prior,
    podUrl,
    ...(podId ? { podId } : {}),
    workspaceId: prior?.workspaceId ?? "",
    agentUserId: grant.computer.id,
    hubApiKey: grant.computer.apiKey,
    credential: "computer",
    computerName: grant.computer.name,
    savedAt: new Date().toISOString(),
  };
  if (grant.computer.expiresAt) config.keyExpiresAt = grant.computer.expiresAt;
  else delete config.keyExpiresAt;
  // The key's id (never the secret): the next device request sends it in `held`.
  if (grant.computer.keyId) config.keyId = grant.computer.keyId;
  else delete config.keyId;
  pod.addPodProfile(profile.name, config);

  for (const a of grant.agents) {
    if ((pod.SURFACE_NAMES as readonly string[]).includes(a.agentType)) {
      pod.setSurfaceAgentKey(a.agentType as import("./pod.js").SurfaceName, {
        hubApiKey: a.apiKey,
        agentUserId: a.agentUserId,
        podUrl,
        ...(a.keyId ? { keyId: a.keyId } : {}),
      });
    }
    presetApprovedKey(a.agentType, { hubApiKey: a.apiKey, agentUserId: a.agentUserId });
    // An agent with a job is also a named agent, so `synap worker --agent <job>` finds its key.
    if (a.role) {
      const { addAgent } = await import("./agents-config.js");
      addAgent(a.role, {
        podName: profile.name,
        podUrl,
        apiKey: a.apiKey,
        agentUserId: a.agentUserId,
        ...(a.keyId ? { keyId: a.keyId } : {}),
        agentType: a.agentType,
        role: a.role,
        label: a.name || a.role,
        createdAt: new Date().toISOString(),
      });
    }
  }
  return config;
}

/** The approved agents this CLI has an installer for, as `synap connect` targets. */
export async function approvedTargets(grant: DeviceGrant): Promise<import("./targets.js").TargetName[]> {
  const { isTargetName } = await import("./targets.js");
  return grant.agents.map((a) => a.agentType).filter(isTargetName);
}

/**
 * Write each approved agent's own key into its client config — the same
 * installers (`connectAgentsBatch` → `installForTarget`) `synap init` uses —
 * for the callers that have no agents step of their own (`synap login`,
 * reconnect, renewal).
 */
export async function wireApprovedAgents(
  podUrl: string,
  computerKey: string,
  grant: DeviceGrant
): Promise<void> {
  const targets = await approvedTargets(grant);
  if (targets.length === 0) return;
  const { connectAgentsBatch } = await import("./agent-door.js");
  await connectAgentsBatch({ podUrl, apiKey: computerKey }, targets, {});
}

/**
 * Connect this computer to `podUrl` and save the result under profile `name`:
 * the device flow, then `saveDeviceGrant`, then the agents' configs. The agents
 * asked for are the ones found on this machine. Returns the saved profile, or
 * null after printing why (denied, expired, or the pod can't do it).
 */
export async function connectThisComputer(
  podUrl: string,
  profile: { name: string; podId?: string },
  opts: { agents?: readonly string[]; wireAgents?: boolean } = {}
): Promise<import("./pod.js").LocalPodConfig | null> {
  let agents = opts.agents;
  if (!agents) {
    const { detectAgents } = await import("./agent-detect.js");
    agents = detectAgents()
      .filter((r) => r.found)
      .map((r) => r.target);
  }
  let outcome: DeviceConnectOutcome;
  try {
    outcome = await deviceConnect(podUrl, { agents });
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    return null;
  }
  if (outcome.status !== "approved") {
    log.error(outcome.message);
    return null;
  }
  const config = await saveDeviceGrant(podUrl, outcome.grant, profile);
  log.success(`${outcome.grant.computer.name} connected to ${podHost(podUrl)}`);
  printDeviceNotWorn(outcome.grant);
  if (opts.wireAgents !== false) await wireApprovedAgents(podUrl, config.hubApiKey, outcome.grant);
  return config;
}

// ─── enrolment: an agent belongs on an enrolled computer ──────────────────────

const normPodUrl = (u: string) => u.replace(/\/+$/, "");

/**
 * The saved profile holding this computer's own key for `podUrl`, if any: the
 * computer's key from the device flow (`credential: "computer"`,
 * `saveDeviceGrant`). The pod cannot tell a computer that never enrolled from
 * a person's key (decision 59c75aab: it never trusts a client-claimed machine
 * id), so the CLI asks first.
 */
export function computerProfileFor<P extends { config: { podUrl: string; credential?: string } }>(podUrl: string, profiles: P[]): P | undefined {
  return profiles.find((p) => normPodUrl(p.config.podUrl) === normPodUrl(podUrl) && p.config.credential === "computer");
}

/** What the person runs to enrol this computer on `podUrl`. */
export function enrolCommand(podUrl: string, profiles: Array<{ name: string; config: { podUrl: string } }>): string {
  const saved = profiles.find((p) => normPodUrl(p.config.podUrl) === normPodUrl(podUrl));
  // `synap init` keeps a saved key that still works, so a saved pod is enrolled by reconnecting it.
  return saved ? `synap login --reconnect ${saved.name}` : "synap init";
}

/** The stop line for an agent asked for on a computer that never enrolled. */
export function notEnrolledMessage(podUrl: string, then: string, command: string): string {
  return `This computer is not enrolled on ${podHost(podUrl)}: run \`${command}\` to connect it, then ${then}. An agent made from a computer that never enrolled belongs to no computer.`;
}

/**
 * The enrol-first door (founder, 2026-10-31, Q3): `synap agents add` and
 * `synap worker --agent` on a computer that never enrolled on `podUrl` stop
 * here with what to run, and, with a person at the terminal, offer to connect
 * it now (the device flow, `connectThisComputer`). Enrolled: the computer's
 * own key, the one an agent is minted with so it belongs to this computer. The
 * pod's own rule does not change.
 */
export async function ensureComputerEnrolled(
  podUrl: string,
  then: string,
  deps: {
    profiles?: () => Array<{ name: string; config: import("./pod.js").LocalPodConfig }>;
    interactive?: boolean;
    confirm?: (message: string) => Promise<boolean>;
    connect?: typeof connectThisComputer;
  } = {}
): Promise<{ enrolled: true; computerKey: string; computerName?: string } | { enrolled: false; message: string }> {
  const profiles = (deps.profiles ?? (await import("./pod.js")).listPodProfiles)();
  const enrolled = computerProfileFor(podUrl, profiles);
  if (enrolled)
    return {
      enrolled: true,
      computerKey: enrolled.config.hubApiKey,
      ...(enrolled.config.computerName ? { computerName: enrolled.config.computerName } : {}),
    };
  const command = enrolCommand(podUrl, profiles);
  const message = notEnrolledMessage(podUrl, then, command);
  const saved = profiles.find((p) => normPodUrl(p.config.podUrl) === normPodUrl(podUrl));
  const interactive = deps.interactive ?? (!!process.stdin.isTTY && !!process.stdout.isTTY);
  // No saved pod (a key from the environment): `synap init` is the person's to run.
  if (!interactive || !saved) return { enrolled: false, message };
  log.warn(message);
  const confirm =
    deps.confirm ??
    (async (m: string) => {
      const prompts = (await import("prompts")).default;
      const { ok } = await prompts({ type: "confirm", name: "ok", message: m, initial: true });
      return ok === true;
    });
  if (!(await confirm(`Connect this computer to ${podHost(podUrl)} now?`))) return { enrolled: false, message };
  const connected = await (deps.connect ?? connectThisComputer)(podUrl, { name: saved.name });
  return connected?.credential === "computer"
    ? { enrolled: true, computerKey: connected.hubApiKey, ...(connected.computerName ? { computerName: connected.computerName } : {}) }
    : { enrolled: false, message };
}
