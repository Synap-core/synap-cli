/**
 * The pod side of a host job, as the host runner sees it: lease, heartbeat,
 * report, finish. ONE module, so the wire shape lives in one place.
 *
 * The wire's single definition is `@synap-core/types/host-jobs` (backend,
 * plan 64072312 U7, PR #779), the zod schemas the pod's routes parse every body
 * with. Until a types release carries it, this file mirrors its shapes in plain
 * TypeScript, and test/host-wire-parity.test.ts compares the two whenever the
 * backend source is checked out beside this repo. Routes: `/api/hub/host-jobs/*`.
 *
 * Every call carries the COMPUTER's own key (device flow, scope `host.runner`,
 * "Installs from the pod" in pod admin › Computers). The runner never holds an
 * installation's key in its state files; it reads its own key from the CLI's
 * config at start, like `synap worker` and `synap box serve`.
 */

import { randomUUID } from "node:crypto";
import type { HubConfig } from "../hub-client.js";
import { clientHeader } from "../conversation-headers.js";
import type { ReadConfinement } from "./confine.js";

/**
 * What a host job does. Mirrors `HOST_JOB_WIRE_KINDS` (`host_jobs.kind`).
 * `verify` (one installer, reconciliation f75fbb48 §3.2): check an installation
 * again and report what was found; the pod queues it when a check is due.
 */
export const HOST_JOB_KINDS = ["install", "remove", "update", "verify", "provider_op", "verb"] as const;
export type HostJobKind = (typeof HOST_JOB_KINDS)[number];

/**
 * `agent_add` (backend#1764, migration 0498; founder decision 6d3306dd): add an
 * agent from a template to this computer, clicked in pod admin. It has no
 * installation, so it is not one of {@link HOST_JOB_KINDS}: the pod hands one
 * only to a runner whose lease names it in `jobKinds` (`agent-add.ts` runs it).
 *
 * TODO(@synap-core/types/host-jobs): read `HOST_JOB_WIRE_KINDS`,
 * `AgentAddJobSpec`, `LeasedAgentAddJob`, `HostJobAgentKeyAnswer` and
 * `AgentAddJobOutput` from the published subpath once a types release carries
 * backend#1764; until then these mirror its source (host-wire parity test).
 */
export const AGENT_ADD_JOB_KIND = "agent_add";

/** An `agent_add` job's spec, as the click queued it. It carries no secret. Mirrors `AgentAddJobSpec`. */
export interface AgentAddJobSpec {
  op: "agent_add";
  /** The agent template (`GET /api/hub/agent-templates/:slug` reads it). */
  templateSlug: string;
  /** Its program (the template's harness), e.g. `claude-code`. */
  agentType: string;
  /** The agent the click made, on this computer. */
  agentUserId: string;
  /** Its duty's slug, null for the program's plain agent. */
  role: string | null;
  /** The OS user it runs as (the computer key's seat), null when none. */
  seat: string | null;
}

/** A leased `agent_add`: no installation, its spec says what to add. Mirrors `LeasedAgentAddJob`. */
export interface LeasedAgentAddJob {
  id: string;
  kind: typeof AGENT_ADD_JOB_KIND;
  leaseId: string;
  leaseExpiresAt: string;
  heartbeatIntervalSeconds: number;
  attempt: number;
  queuedAt: string;
  installation: null;
  spec: AgentAddJobSpec;
  parameters: Record<string, unknown>;
}

/**
 * `POST /host-jobs/:id/agent-key`: the agent's key, answered ONCE per job and
 * only after the job's `running` heartbeat. Written into the program's MCP
 * config, never logged. Mirrors `HostJobAgentKeyAnswer`.
 */
export interface HostJobAgentKeyAnswer {
  agentUserId: string;
  agentType: string;
  templateSlug: string;
  role: string | null;
  seat: string | null;
  /** "Claude Code on devbox". */
  displayName: string;
  apiKey: string;
  keyId: string;
  expiresAt: string | null;
}

/**
 * `cli_update` (plan d8d386c6 §2): update synap on this computer, clicked in pod
 * admin ("Update now"). Like `agent_add` it has no installation and is handed
 * only to a runner whose lease names it in `jobKinds`: the waker's, which the
 * update restarts. Its finish (`done`, "installed <v>, restarting") is sent
 * BEFORE the restart; the pod confirms it by the next poll's version.
 * From `@synap-core/types/host-jobs` once published (plan d8d386c6).
 */
export const CLI_UPDATE_JOB_KIND = "cli_update";

/** A leased `cli_update`: no installation, an empty spec. */
export interface LeasedCliUpdateJob {
  id: string;
  kind: typeof CLI_UPDATE_JOB_KIND;
  leaseId: string;
  leaseExpiresAt: string;
  heartbeatIntervalSeconds: number;
  attempt: number;
  queuedAt: string;
  installation: null;
  spec: Record<string, unknown>;
  parameters: Record<string, unknown>;
}

/**
 * `script_once`: a short script an agent filed, that a person approved with a
 * key the agent never reads. No installation; the pod hands one only to a
 * runner whose lease names it in `jobKinds` (`script-once.ts` runs it).
 * Mirrors `@synap-core/types/host-jobs` (host-wire parity test).
 */
export const SCRIPT_ONCE_JOB_KIND = "script_once";

/** A leased `script_once`: its spec is what the person was shown. It carries no key. Mirrors `LeasedScriptOnceJob`. */
export interface LeasedScriptOnceJob {
  id: string;
  kind: typeof SCRIPT_ONCE_JOB_KIND;
  leaseId: string;
  leaseExpiresAt: string;
  heartbeatIntervalSeconds: number;
  attempt: number;
  queuedAt: string;
  installation: null;
  spec: {
    op: "script_once";
    interpreter: string;
    script: string;
    scriptSha256: string;
    envName: string;
    timeoutSeconds: number;
    /** true: the person approved the script using their real HOME (logins, files); in the binding. */
    useMyLogins: boolean;
    purpose: string;
    whereToFind: string | null;
    touches: string[];
    machineUserId: string;
    machineName: string | null;
    seat: string | null;
  };
  /** sha256 of what the person approved (`scriptOnceBinding`). */
  approvedBinding: string;
  parameters: Record<string, unknown>;
}

/** What an `agent_add` finish sends in `output`. Mirrors `AgentAddJobOutput`. */
export interface AgentAddJobOutput {
  detect: { found: boolean; version?: string | null; path?: string | null };
  login?: { ok: boolean; exitCode?: number | null; excerpt?: string };
  /** Where the MCP config was written: a path, never its content. */
  mcpConfigPath?: string;
}

/** Each log end, in UTF-8 bytes. Mirrors `HOST_LOG_CAP`. */
export const HOST_LOG_CAP = 64 * 1024;
/** The pod refuses a body past this size (413). Mirrors `HOST_BODY_MAX_BYTES`. */
export const HOST_BODY_MAX_BYTES = 2 * 1024 * 1024;
/**
 * A read recipe's answer: what its last step printed, in UTF-8 bytes, sent as
 * the finish's `output.stdout` (Libraries P3: a `library-search` recipe prints
 * its rows; the pod waits for them). Mirrors `HOST_VERB_STDOUT_CAP`.
 */
export const HOST_VERB_STDOUT_CAP = 64 * 1024;
/**
 * How long the pod may hold an empty lease open for a job to arrive (seconds;
 * the request's own timeout is 30 s). A pod that does not know `waitSeconds`
 * answers at once, as before.
 */
export const HOST_LEASE_WAIT_SECONDS = 20;

/**
 * The finish body's string and list limits, as `HostJobFinishBodySchema`
 * declares them (a parity test reads the schema). A finish past one is
 * refused whole (HTTP 400), so the pod never learns the job's outcome:
 * {@link fitFinishBody} keeps every finish inside them.
 */
export const HOST_STEP_NAME_MAX = 100;
export const HOST_STEP_DETAIL_MAX = 1000;
export const HOST_STEPS_MAX = 100;
export const HOST_INFRA_REASON_MAX = 1000;
export const HOST_CLEANED_UP_ITEM_MAX = 300;
export const HOST_CLEANED_UP_MAX = 100;

/**
 * What an installation is (reconciliation f75fbb48 §3.1): `service` runs as
 * compose services from the approved manifest; `tool` is a program installed
 * by the per-OS steps the manifest declares.
 */
export const INSTALLATION_KINDS = ["service", "tool"] as const;
export type InstallationKind = (typeof INSTALLATION_KINDS)[number];

/** The finish verdicts. Mirrors `HostJobFinishBodySchema.status`. */
export const HOST_FINISH_STATUSES = ["done", "failed", "stopped", "timeout", "infra"] as const;
export type HostFinishStatus = (typeof HOST_FINISH_STATUSES)[number];

export interface HostLog {
  head?: string;
  tail?: string;
  totalBytes?: number | null;
  truncated?: boolean;
}

/**
 * This runner process's id, sent on every lease. Minted once per process: the
 * pod reads a new one (or a long silence) as the runner coming back, and checks
 * every tool on the computer again (backend services/host-jobs `noteHostRunner`).
 */
export const RUNNER_ID = randomUUID();

/** A leased job, as the lease route answers it (`LeasedHostJob`). */
export interface LeasedHostJob {
  id: string;
  kind: HostJobKind;
  leaseId: string;
  leaseExpiresAt: string;
  heartbeatIntervalSeconds: number;
  attempt: number;
  queuedAt: string;
  installation: {
    id: string;
    /** Always sent by the pod; derived from the manifest when absent (`installationKind`). */
    kind?: InstallationKind;
    capabilityKey: string;
    /** The version the person approved (an upgrade is a new approval). */
    desiredVersion?: string | null;
    capabilityVersion: string | null;
    upstreamVersion: string | null;
    /** The manifest AS APPROVED: the runner writes compose from it only. */
    manifest: Record<string, unknown>;
    /** Service id → image digest, as consented. */
    digests: Record<string, string>;
    /**
     * The installation's settings AS APPROVED, read at the lease with the
     * manifest they were checked against (backend#1592). `{}` when it declares
     * none. Absent from an older pod. The runner writes
     * `{ version: settingsVersion, values: settings }` to
     * `{tools}/<capabilityKey>/settings.json` and fills `{setting:<key>}` from
     * them (`tool-setup.ts`).
     */
    settings?: Record<string, unknown>;
    /** `manifest.settings.version` (1 when unstated); null when it declares no settings. */
    settingsVersion?: number | null;
    /**
     * Each `location` setting with a value, as the pod resolved it at THIS
     * lease (backend#1680): the storage computer, the folder, and the library
     * kept there. The runner writes it beside the settings, as
     * `{tools}/<capabilityKey>/locations.json` (`tool-setup.ts`), so the tool
     * sends what it makes to that library through the pod. Absent when the
     * installation names no location (and from an older pod).
     */
    locations?: Record<string, LeasedLocation>;
  };
  bindingId: string | null;
  skillId: string | null;
  /** The job as queued (the op, its input). */
  spec: Record<string, unknown>;
  parameters: Record<string, unknown>;
  /**
   * A hosted verb's input files (kind `verb`): each `file` / `files` param of
   * its recipe, as a link signed at this lease for the job's owner
   * (`HostJobInputFile`). `parameters` keeps the pod file ids.
   */
  inputs?: Record<string, HostJobInputFile[]>;
}

/** What a lease answers in `job`: an installation's job, an `agent_add` or a `cli_update` (told apart by `kind`). */
export type LeasedJob = LeasedHostJob | LeasedAgentAddJob | LeasedCliUpdateJob | LeasedScriptOnceJob;

/** What a heartbeat and a finish name: the job and the lease held on it. */
export type HeldJob = Pick<LeasedHostJob, "id" | "leaseId">;

/** A location setting as a lease hands it to the runner. Mirrors `LeasedLocation`. */
export interface LeasedLocation {
  computerId: string;
  computerName: string | null;
  path: string;
  /** `<computerName>:<path>`, the library's location; null when the computer is gone. */
  location: string | null;
  libraryId: string | null;
}

/**
 * The ONE built-in host capability every runner has (backend#1680,
 * `@synap-core/types/capability-manifest/computer-files.ts`): the pod queues
 * it as a `verb` job whose spec says `builtin: "computer-files"`, on the
 * installation of a location's engine, and the runner runs its two recipes
 * itself (`computer-files.ts`), never a manifest recipe or a program.
 * Mirrors `COMPUTER_FILES_CAPABILITY` / `COMPUTER_FILES_RECIPES`.
 */
export const COMPUTER_FILES_CAPABILITY = "computer-files";
export const COMPUTER_FILES_RECIPES = ["folder-check", "folder-ensure"] as const;
export type ComputerFilesRecipe = (typeof COMPUTER_FILES_RECIPES)[number];

/** A built-in recipe's printed answer: a folder's state. Mirrors `FolderStateSchema` (and its limits). */
export interface FolderState {
  path: string;
  exists: boolean;
  writable: boolean;
  created?: boolean;
  /** Free and total space of the disk that holds the folder; null when the computer cannot say. */
  freeBytes: number | null;
  totalBytes: number | null;
  /** The sentence a person reads when the folder cannot be made or written. */
  error?: string;
}
/** Mirrors `FolderStateSchema`'s `path` and `error` maxima. */
export const FOLDER_STATE_PATH_MAX = 1024;
export const FOLDER_STATE_ERROR_MAX = 500;

/** One input file of a hosted verb. Mirrors `HostJobInputFile`. */
export interface HostJobInputFile {
  fileEntityId: string;
  url: string;
  expiresAt: string;
  /** A safe file name to write it under, never a path. */
  name: string;
  mimeType: string | null;
  size: number | null;
}

/** One output a hosted verb wrote, as the finish carries it. Mirrors `HostJobFileSchema`. */
export interface HostJobFile {
  param: string;
  name: string;
  size?: number;
  uploadToken?: string;
  error?: string;
}

/** The upload ticket `POST /host-jobs/:id/uploads` answers (the requester's presigned PUT). */
export interface HostUploadTicket {
  uploadUrl: string;
  method: "PUT";
  headers: Record<string, string>;
  uploadToken: string;
}

/** Files one hosted verb run may return. Mirrors `HOST_VERB_MAX_FILES`. */
export const HOST_VERB_MAX_FILES = 20;

export interface HeartbeatAnswer {
  leaseExpiresAt: string;
  stopRequested: boolean;
  /** A person asked for this job's logs: send them in the next report. */
  logsRequested: boolean;
}

export interface ServiceHealth {
  healthy: boolean;
  detail?: string;
  checkedAt?: string;
}

export interface HealthReport {
  services: Record<string, ServiceHealth>;
  versions?: Record<string, { digest?: string; version?: string }>;
  ports?: Array<{ service: string; port: number; host: "127.0.0.1" }>;
  disk?: { usedMb?: number; freeMb?: number };
}

/**
 * A tool's check, as a report and a finish carry it (`ComputerToolReportSchema`
 * merged into the host-job wire, @synap-core/types/host-jobs, backend#779). The pod
 * derives health from it: drift from `observedVersion` against the manifest's
 * range, stale from the check's age.
 */
export interface ToolCheck {
  /** The version the tool printed (`captureVersion`), null when none was captured. */
  observedVersion: string | null;
  /** `process.platform` / `process.arch` of this computer. */
  os: string;
  arch: string;
  /** Null when no check ran (a step failed before it). */
  verify: {
    ok: boolean;
    exitCode: number | null;
    /** Redacted, at most 2000 characters. */
    excerpt: string;
    /** sha256 of the full output, before redaction. */
    outputSha256: string;
    smoke?: { ok: boolean; exitCode: number | null; excerpt: string };
  } | null;
}

/**
 * What a running tool says about ITSELF (backend#1592, `HostToolStateSchema`):
 * running, paused (by the person: nothing is wrong) or stopped (it needs the
 * person; `reason` says why). Read from the file the tool keeps,
 * `{tools}/<capabilityKey>/state.json` (`readToolState`), and sent with a
 * verify and every lifecycle finish but a remove's.
 */
export const TOOL_STATES = ["running", "paused", "stopped"] as const;
export type ToolState = (typeof TOOL_STATES)[number];
/** Mirrors `TOOL_STATE_REASON_MAX`. */
export const TOOL_STATE_REASON_MAX = 300;

export interface HostToolState {
  state: ToolState;
  reason?: string;
  /** When it entered this state: an ISO 8601 date-time with an offset. */
  since?: string;
}

export interface ReportBody extends Partial<ToolCheck> {
  leaseId: string;
  health?: HealthReport;
  /** Sent only after a heartbeat answered `logsRequested`; masked. */
  log?: HostLog;
  /** The tool's own state (`TOOL_STATES`), when it keeps one. */
  toolState?: HostToolState;
}

export interface FinishStep {
  name: string;
  ok: boolean;
  detail?: string;
  durationMs?: number;
}

export interface FinishBody extends Partial<ToolCheck> {
  leaseId: string;
  status: HostFinishStatus;
  durationMs?: number | null;
  /** Required when status = infra. */
  infraReason?: string;
  steps?: FinishStep[];
  log?: HostLog;
  /** A provider op's contract output (url, state, handle, …). */
  output?: Record<string, unknown>;
  /** What the runner removed on a failure path. */
  cleanedUp?: string[];
  /** A hosted verb's outputs, each uploaded first (`HostHub.upload`). */
  files?: HostJobFile[];
  /**
   * The tool's own state, when it keeps one. A lifecycle finish (install,
   * update, remove) without it clears the state the pod kept.
   */
  toolState?: HostToolState;
  /**
   * A READ verb job only (`spec.effect = "read"`): what confined its steps,
   * or `none` when the runner refused it for want of a sandbox. Not in the
   * pod's schema yet: an older pod drops it (`HostJobFinishBodySchema` strips
   * unknown keys), so it is safe to send now.
   */
  readConfinement?: ReadConfinement;
}

/**
 * Why a job's own `stop` signal aborted (`signal.reason`): a person asked to
 * stop it, the lease was lost, or the runner itself is stopping. An `agent_add`
 * reads it to finish `stopped`, say nothing, or finish `infra`.
 */
export const ABORT_STOPPED = "stopped";
export const ABORT_LOST = "lease-lost";
export const ABORT_RUNNER_STOPPED = "runner-stopped";

/** 404 / 409: the pod no longer holds this lease for us. Stop, clean up, never report or finish. */
export class HostLeaseLostError extends Error {
  constructor(jobId: string, status: number) {
    super(`lease on host job ${jobId} lost (HTTP ${status})`);
    this.name = "HostLeaseLostError";
  }
}

/**
 * The pod will not lease to this computer: 401/403 (the pod's refusal says
 * why: `SCOPE_REQUIRED` when its key lacks `host.runner`, i.e. the person has
 * not turned on "Installs from the pod" for it; `NOT_A_COMPUTER` when the key
 * is not the computer's own) or 404 (a pod without the host-job doors).
 * Not a failed read: the person changes it on the pod, so the runner asks
 * again on a slow clock (`serveHost`'s `closedWaitMs`).
 */
export class HostDoorClosedError extends Error {
  /** The pod's own refusal code (`SCOPE_REQUIRED`, `NOT_A_COMPUTER`, ...), when its answer carried one. */
  readonly code?: string;
  /** The pod's own words for the refusal, when its answer carried them. */
  readonly podError?: string;
  constructor(
    readonly status: number,
    refusal: { code?: string; error?: string } = {}
  ) {
    const code = refusal.code?.trim() || undefined;
    const podError = refusal.error?.trim() || undefined;
    const said = `HTTP ${status}${code ? ` ${code}` : ""}`;
    super(
      status === 404
        ? "this pod has no host-job doors yet (update the pod)"
        : podError
          ? `this computer does not install from the pod: ${podError} (${said})`
          : `this computer does not install from the pod: turn on "Installs from the pod" for it in pod admin › Computers (${said})`
    );
    this.name = "HostDoorClosedError";
    this.code = code;
    this.podError = podError;
  }
}

/** The pod's `{code, error}` refusal body, cut to a line each; `{}` when the body is not one. */
export function refusalOf(text: string): { code?: string; error?: string } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return {};
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  const b = body as Record<string, unknown>;
  const line = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? clip(v.replace(/\s+/g, " ").trim(), max) : undefined);
  const code = line(b.code, 60);
  const error = line(b.error, 300);
  return { ...(code ? { code } : {}), ...(error ? { error } : {}) };
}

/** service when the manifest declares `services`, tool when it declares `install` steps; both or neither: null. */
export function installationKind(job: Pick<LeasedHostJob, "installation">): InstallationKind | null {
  if (job.installation.kind) return job.installation.kind;
  const m = job.installation.manifest ?? {};
  const spec = (m.spec && typeof m.spec === "object" ? m.spec : m) as Record<string, unknown>;
  const service = Array.isArray(spec.services);
  const tool = !!spec.install && typeof spec.install === "object";
  if (service === tool) return null;
  return service ? "service" : "tool";
}

export interface HostHub {
  /**
   * The next job, or null. `waitSeconds`: the pod may hold the call open that
   * long for a job to arrive (a long poll), so a job queued meanwhile starts at
   * once instead of at the next pass.
   */
  lease(
    capacity?: { cpus?: number; memoryMb?: number; diskGb?: number },
    /**
     * `jobKinds`: the kinds this runner runs beyond the installation kinds
     * (`["agent_add"]`). Absent: the pod hands it installation jobs only, and a
     * pod that does not know the field ignores it.
     */
    opts?: { waitSeconds?: number; jobKinds?: readonly string[] }
  ): Promise<LeasedJob | null>;
  heartbeat(job: HeldJob, phase: "setup" | "running"): Promise<HeartbeatAnswer>;
  report(job: LeasedHostJob, body: Omit<ReportBody, "leaseId">): Promise<unknown>;
  finish(job: HeldJob, body: Omit<FinishBody, "leaseId">): Promise<unknown>;
  /** A hosted verb's output: a presigned PUT minted for the run's requester. */
  upload(job: LeasedHostJob, file: { filename: string; mimeType: string; size: number }): Promise<HostUploadTicket>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Cut text to `max` characters, ending with "…" when it was cut. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * A step's name as a short label within the pod's limit: past it, a URL
 * becomes its file name, then an absolute path its file name, then the
 * label is cut. The full text stays in the job's log.
 */
export function fitStepName(name: string, max = HOST_STEP_NAME_MAX): string {
  if (name.length <= max) return name;
  let short = name.replace(/\bhttps?:\/\/\S+/g, (u) => {
    const last = u.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/").pop();
    return last || u;
  });
  if (short.length > max) short = short.replace(/(^|\s)(\/[^\s]+)/g, (_m, pre: string, p: string) => `${pre}${p.split("/").pop() || p}`);
  return clip(short, max);
}

/** The finish body inside every limit of the pod's schema (names, details, lists). */
export function fitFinishBody<T extends Omit<FinishBody, "leaseId">>(body: T): T {
  const out: T = { ...body };
  if (body.steps) {
    out.steps = body.steps.slice(0, HOST_STEPS_MAX).map((s) => ({
      ...s,
      name: fitStepName(s.name) || "step",
      ...(s.detail !== undefined ? { detail: clip(s.detail, HOST_STEP_DETAIL_MAX) } : {}),
    }));
  }
  if (body.infraReason !== undefined) out.infraReason = clip(body.infraReason, HOST_INFRA_REASON_MAX);
  if (body.cleanedUp) out.cleanedUp = body.cleanedUp.slice(0, HOST_CLEANED_UP_MAX).map((c) => clip(c, HOST_CLEANED_UP_ITEM_MAX));
  return out;
}

/** The pod refused a request as malformed (HTTP 400): resending the same body cannot help. */
export class HostRequestRefusedError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "HostRequestRefusedError";
  }
}

/** Cut a log end to the wire's cap (UTF-8 bytes), keeping its start (head) or its end (tail). */
export function capLogEnd(text: string, end: "head" | "tail", cap = HOST_LOG_CAP): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= cap) return text;
  const cut = end === "head" ? buf.subarray(0, cap) : buf.subarray(buf.length - cap);
  // A cut inside a multi-byte character decodes to U+FFFD; drop it rather than send a broken glyph.
  return cut.toString("utf8").replace(/^�|�$/g, "");
}

export function createHostHub(
  cfg: Pick<HubConfig, "podUrl" | "apiKey">,
  fetchImpl: FetchLike = fetch,
  /** The device manifest v1 (cached by the caller); rides each lease. An older pod's lease schema passes the extra field through and ignores it. */
  manifest?: () => Promise<unknown>
): HostHub {
  const base = `${cfg.podUrl.replace(/\/+$/, "")}/api/hub/host-jobs`;

  async function post(path: string, body: unknown, jobId?: string): Promise<unknown> {
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > HOST_BODY_MAX_BYTES) {
      throw new Error(`POST host-jobs${path}: body is over ${HOST_BODY_MAX_BYTES} bytes`);
    }
    const res = await fetchImpl(`${base}${path}`, {
      method: "POST",
      // Names the host runner (`synap-host/<v>`): the pod counts calls per client.
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json", ...clientHeader("synap-host") },
      body: payload,
      signal: AbortSignal.timeout(30_000),
    });
    if (jobId && (res.status === 404 || res.status === 409)) throw new HostLeaseLostError(jobId, res.status);
    if (!jobId && [401, 403, 404].includes(res.status)) {
      // The pod's own refusal ({code, error}) is what the person needs to read, not a guess.
      // empty-ok: a refusal with no readable body is still a closed door, said by its status.
      throw new HostDoorClosedError(res.status, refusalOf(await res.text().catch(() => "")));
    }
    if (!res.ok) {
      // empty-ok: only the error's detail; the HTTP status is thrown either way.
      const text = await res.text().catch(() => "");
      const message = `POST host-jobs${path} failed (HTTP ${res.status})${text ? `: ${text.slice(0, 300)}` : ""}`;
      if (res.status === 400) throw new HostRequestRefusedError(message, res.status);
      throw new Error(message);
    }
    return res.json();
  }

  const jobPath = (job: HeldJob, verb: string) => `/${encodeURIComponent(job.id)}/${verb}`;

  return {
    async lease(capacity, opts) {
      // Every lease says what this computer is, so the pod knows its processor before an
      // install: a tool built for one processor is refused on another, before anyone approves.
      // `runner` is this process: a new one (the worker restarted, the CLI was updated, the
      // computer rebooted) is how the pod knows to check every tool here again (self-heal).
      // empty-ok: a manifest that cannot be built never blocks a lease; the lease goes without it
      const m = manifest ? await manifest().catch(() => undefined) : undefined;
      const seen = {
        os: process.platform,
        arch: process.arch,
        runner: RUNNER_ID,
        ...(m ? { manifest: m } : {}),
        ...(opts?.waitSeconds ? { waitSeconds: opts.waitSeconds } : {}),
        ...(opts?.jobKinds?.length ? { jobKinds: [...opts.jobKinds] } : {}),
      };
      const body = (await post("/lease", capacity ? { ...seen, capacity } : seen)) as { job?: LeasedJob | null };
      return body.job ?? null;
    },
    async heartbeat(job, phase) {
      return (await post(jobPath(job, "heartbeat"), { leaseId: job.leaseId, phase }, job.id)) as HeartbeatAnswer;
    },
    async report(job, body) {
      return post(jobPath(job, "report"), { leaseId: job.leaseId, ...body }, job.id);
    },
    async finish(job, body) {
      return post(jobPath(job, "finish"), { leaseId: job.leaseId, ...body }, job.id);
    },
    async upload(job, file) {
      return (await post(jobPath(job, "uploads"), { leaseId: job.leaseId, ...file }, job.id)) as HostUploadTicket;
    },
  };
}
