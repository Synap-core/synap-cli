/**
 * The host runner's loop (`synap worker`, alone with `--host-only`): one job at
 * a time, no AI.
 *
 *   lease ─▶ heartbeat setup ─▶ check the manifest snapshot, write compose,
 *         ─▶ disk guard, images by digest ─▶ heartbeat RUNNING (200) ─▶ start
 *         ─▶ health within its clock ─▶ report ─▶ finish
 *   on any failure: remove everything this job started, then finish failed
 *   on a lost lease (404/409, or the lease ran out unrenewed): remove what this
 *   job started and say NOTHING more to the pod (no report, no finish)
 *
 * The lease protocol is the box runner's (`src/lib/box/provisioner.ts`):
 * containers start only after a `phase: "running"` heartbeat answered 200,
 * because from then on the pod never re-leases the job; a lost lease ends the
 * work without a finish, because the pod already gave the job up.
 *
 * An installation is a `service` or a `tool` (reconciliation f75fbb48 §3.1):
 * - service: install, update (keeps the previous compose and rolls back to it
 *   when the new version is not healthy), remove (keeps the data folder unless
 *   the job says `keepData: false`), verify (health again, reported),
 *   provider_op (provider-ops.ts);
 * - tool: install, update, remove and verify run the manifest's per-OS steps
 *   and check (tool-run.ts); the finish carries what the check found.
 * - verb (hosted verbs, plan U8): one recipe of a tool installed here, with its
 *   input files from the pod and its outputs uploaded back (recipe-run.ts).
 *
 * State on the computer: `<installRoot>/<installation id>/compose.yaml` and
 * its volume folders. It never holds a key: the runner's own key stays in the
 * CLI config it was started with.
 */

import { findRecipe } from "./recipe.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  planInstallation,
  writeInstallation,
  type ContainerRuntime,
  type InstallationPlan,
} from "./compose.js";
import { HEALTH_SECONDS, PULL_SECONDS, START_SECONDS, unhealthySummary, waitHealthy, type HealthResult } from "./health.js";
import { LOG_TAIL_LINES, secretValues, toHostLog } from "./logs.js";
import {
  output,
  parseProviderOp,
  planProviderOp,
  probeBinding,
  writeProviderPlan,
  type ProviderEnv,
  type ProviderPlan,
} from "./provider-ops.js";
import { readComputerManifest } from "./tool.js";
import { defaultContext, envWithPrerequisites, installTool, removeTool, runProcess, verifyTool, type RunContext } from "./tool-run.js";
import { thisComputerReadConfinement, type ConfinementProbe, type ReadConfinement } from "./confine.js";
import {
  applyToolSetup,
  checkRemovable,
  hasToolSetup,
  planToolSetup,
  readToolState,
  refreshLocations,
  removeHasLoginItem,
  removeToolFiles,
  stateFileOf,
  stopToolLoginItem,
  turnedOffState,
  verifyToolSetup,
  type ToolSetupContext,
  type ToolSetupInput,
  type ToolSetupPlan,
} from "./tool-setup.js";
import { capabilityKeyOk } from "./tool-settings.js";
import { isReadJob, RecipeFailure, runRecipe, type RecipeRunDeps } from "./recipe-run.js";
import { checkComputerFilesJob, runComputerFiles } from "./computer-files.js";
import { runAgentAddJob, type AgentAddContext } from "./agent-add.js";
import { runScriptOnceJob, type ScriptOnceContext } from "./script-once.js";
import { runCliUpdateJob, type CliUpdateContext } from "./cli-update.js";
import {
  ABORT_LOST,
  ABORT_RUNNER_STOPPED,
  ABORT_STOPPED,
  AGENT_ADD_JOB_KIND,
  SCRIPT_ONCE_JOB_KIND,
  CLI_UPDATE_JOB_KIND,
  COMPUTER_FILES_CAPABILITY,
  fitFinishBody,
  HOST_LEASE_WAIT_SECONDS,
  HOST_VERB_STDOUT_CAP,
  capLogEnd,
  HostDoorClosedError,
  HostLeaseLostError,
  HostRequestRefusedError,
  installationKind,
  type FinishBody,
  type FinishStep,
  type HealthReport,
  type HostHub,
  type HostJobFile,
  type HostLog,
  type HostToolState,
  type LeasedJob,
  type ToolCheck,
} from "./wire.js";

export interface RunnerConfig extends ProviderEnv {
  /** Wait unless the installation folder's disk keeps this much free after the job's declared disk. */
  minFreeDiskMb: number;
  maxLimits?: { cpus: number; memoryMb: number };
}

export interface Clocks {
  pullMs: number;
  startMs: number;
  healthMs: number;
}

export const DEFAULT_CLOCKS: Clocks = { pullMs: PULL_SECONDS * 1000, startMs: START_SECONDS * 1000, healthMs: HEALTH_SECONDS * 1000 };

export interface RunnerDeps {
  hub: HostHub;
  /**
   * How an `agent_add` runs here (`agent-add.ts`): set only on the waker's
   * runner. With it, each lease names `agent_add` in `jobKinds` (`serveHost`).
   */
  agentAdd?: AgentAddContext;
  /**
   * How a `cli_update` runs here (`cli-update.ts`): set only on the waker's
   * runner, which the update restarts. With it, each lease names `cli_update`
   * in `jobKinds` (`serveHost`).
   */
  cliUpdate?: CliUpdateContext;
  /**
   * How a `script_once` runs here (`script-once.ts`): set only on the waker's
   * runner. With it, each lease names `script_once` in `jobKinds` (`serveHost`).
   */
  scriptOnce?: ScriptOnceContext;
  runtime: ContainerRuntime;
  config: RunnerConfig;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  /** Free MB on the disk holding a path (statfs). */
  freeDiskMb?: (p: string) => number;
  clocks?: Partial<Clocks>;
  healthIntervalMs?: number;
  /** The runner is stopping: end the current job (cleaned up, finished infra). */
  signal?: AbortSignal;
  /** Values that must never leave in a log (the computer's own key, …). */
  secrets?: string[];
  /** Heartbeat cadence override (tests); default the job's interval, at least 5 s. */
  heartbeatMs?: number;
  /** Where a hosted verb's job folders go (default `~/.synap/tools/work`). */
  workRoot?: string;
  /**
   * How a `tool` job runs here: the worker has no person to ask (the default);
   * `synap tools` at the keyboard does, so admin steps and scripts are asked.
   */
  toolContext?: () => RunContext;
  /**
   * How this computer confines a read-only recipe (default: probed once per
   * process, `thisComputerReadConfinement`). Asked only for a read job.
   */
  readConfinement?: () => Promise<ConfinementProbe>;
}

/** A step failed: the job ends failed (or timeout / stopped / infra), after cleanup. */
class StepFailure extends Error {
  constructor(
    message: string,
    readonly verdict: FinishBody["status"] = "failed"
  ) {
    super(message);
  }
}

/** The lease is gone: stop, clean up, say nothing. */
class LeaseGone extends Error {}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function statfsFreeMb(p: string): number {
  let dir = p;
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const s = fs.statfsSync(dir);
  return Math.floor((s.bavail * s.bsize) / (1024 * 1024));
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new StepFailure(`${what} did not finish within ${Math.round(ms / 1000)} s`, "timeout")), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

/**
 * Work one leased job to its end. Returns the finish body sent, or null when
 * the lease was lost (nothing more was said to the pod).
 */
export async function runJob(job: LeasedJob, deps: RunnerDeps): Promise<FinishBody | null> {
  const now = deps.now ?? Date.now;
  const clocks = { ...DEFAULT_CLOCKS, ...deps.clocks };
  const startedAt = now();
  const steps: FinishStep[] = [];
  const cleanedUp: string[] = [];
  const stop = new AbortController();
  // An `agent_add` runs from its first heartbeat on: its key is handed out only while the job runs. A `cli_update` too.
  let phase: "setup" | "running" =
    job.kind === AGENT_ADD_JOB_KIND || job.kind === CLI_UPDATE_JOB_KIND || job.kind === SCRIPT_ONCE_JOB_KIND ? "running" : "setup";
  let lost = false;
  let stopped = false;
  let logsRequested = false;
  let leaseExpiresAt = Date.parse(job.leaseExpiresAt);
  /** Compose projects this job started, and folders it made: removed on every failure path. */
  const started: Array<{ project: string; file?: string }> = [];
  const madeDirs: string[] = [];
  /** The project whose logs a person may ask for. */
  let logProject: string | null = null;
  let logSecrets: string[] = [...(deps.secrets ?? [])];

  const held = () => !lost && now() < leaseExpiresAt;
  const assertHeld = () => {
    if (!held()) {
      if (!lost) deps.log(`job ${job.id}: the lease ran out at ${new Date(leaseExpiresAt).toISOString()} without a renewal`);
      lost = true;
      throw new LeaseGone();
    }
  };
  const assertGoing = () => {
    assertHeld();
    if (stopped) throw new StepFailure("a person asked to stop this job", "stopped");
    if (deps.signal?.aborted) throw new StepFailure("the host runner was stopped mid-job", "infra");
  };

  const beat = async (): Promise<void> => {
    if (lost) return;
    try {
      const a = await deps.hub.heartbeat(job, phase);
      const exp = Date.parse(a.leaseExpiresAt);
      if (Number.isFinite(exp)) leaseExpiresAt = exp;
      if (a.logsRequested) logsRequested = true;
      if (a.stopRequested && !stopped) {
        stopped = true;
        deps.log(`job ${job.id}: Stop requested`);
        stop.abort(ABORT_STOPPED);
      }
    } catch (err) {
      if (err instanceof HostLeaseLostError) {
        lost = true;
        deps.log(`job ${job.id}: ${err.message}`);
        stop.abort(ABORT_LOST);
        return;
      }
      // Transient: the next beat retries before the lease runs out; held() decides when it is too late.
      deps.log(`job ${job.id}: heartbeat failed: ${(err as Error).message}`);
    }
  };

  const heartbeatEvery = deps.heartbeatMs ?? Math.max(5, job.heartbeatIntervalSeconds) * 1000;

  // An `agent_add` has no installation: its own short protocol (agent-add.ts), its lease kept
  // by this loop's heartbeat (a stop asked on the pod, or the lease lost, aborts `signal`).
  if (job.kind === AGENT_ADD_JOB_KIND) {
    const onAbort = () => stop.abort(ABORT_RUNNER_STOPPED);
    deps.signal?.addEventListener("abort", onAbort);
    const timer = setInterval(() => void beat(), heartbeatEvery);
    try {
      return await runAgentAddJob(job, { ...deps, signal: stop.signal });
    } finally {
      clearInterval(timer);
      deps.signal?.removeEventListener("abort", onAbort);
    }
  }
  // A `script_once` has no installation either: its own short protocol (script-once.ts), its lease kept
  // by this loop's heartbeat (a stop asked on the pod, or the lease lost, aborts `signal`).
  if (job.kind === SCRIPT_ONCE_JOB_KIND) {
    const onAbort = () => stop.abort(ABORT_RUNNER_STOPPED);
    deps.signal?.addEventListener("abort", onAbort);
    const timer = setInterval(() => void beat(), heartbeatEvery);
    try {
      return await runScriptOnceJob(job, { ...deps, signal: stop.signal });
    } finally {
      clearInterval(timer);
      deps.signal?.removeEventListener("abort", onAbort);
    }
  }
  // A `cli_update` has no installation either: the one update path (cli-update.ts), its lease kept by this heartbeat.
  // While it waits for running work to end, a stop asked on the pod, the lease lost or the runner stopping aborts `signal`.
  if (job.kind === CLI_UPDATE_JOB_KIND) {
    const onAbort = () => stop.abort(ABORT_RUNNER_STOPPED);
    deps.signal?.addEventListener("abort", onAbort);
    const timer = setInterval(() => void beat(), heartbeatEvery);
    try {
      return await runCliUpdateJob(job, { ...deps, signal: stop.signal });
    } finally {
      clearInterval(timer);
      deps.signal?.removeEventListener("abort", onAbort);
    }
  }

  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    assertGoing();
    const t0 = now();
    try {
      const out = await fn();
      steps.push({ name, ok: true, durationMs: now() - t0 });
      return out;
    } catch (err) {
      if (err instanceof LeaseGone) throw err;
      if (lost) throw new LeaseGone();
      const detail = (err as Error).message.slice(0, 1000);
      steps.push({ name, ok: false, detail, durationMs: now() - t0 });
      // A refusal (ComposeRefusal, ProviderOpRefusal) and a failed command alike end the job failed.
      throw err instanceof StepFailure ? err : new StepFailure(detail);
    }
  };

  const goRunning = async () => {
    phase = "running";
    await beat();
    assertGoing();
  };

  const ensureImages = async (images: string[]) =>
    withTimeout(
      (async () => {
        for (const ref of images) {
          assertGoing();
          if (await deps.runtime.imagePresent(ref)) continue;
          deps.log(`job ${job.id}: pulling ${ref}`);
          await deps.runtime.pull(ref);
        }
      })(),
      clocks.pullMs,
      "pulling the images"
    );

  const healthDeps = {
    runtime: deps.runtime,
    fetchImpl: deps.fetchImpl,
    now,
    sleep: deps.sleep,
    intervalMs: deps.healthIntervalMs,
    signal: stop.signal,
  };

  const collectLog = async (): Promise<HostLog | undefined> => {
    if (!logsRequested || !logProject) return undefined;
    try {
      const text = await deps.runtime.logs(logProject, LOG_TAIL_LINES);
      logsRequested = false;
      return toHostLog(text, logSecrets);
    } catch (err) {
      deps.log(`job ${job.id}: could not read the logs: ${(err as Error).message}`);
      return undefined;
    }
  };

  const healthReport = (plan: InstallationPlan, h: HealthResult): HealthReport => {
    let freeMb: number | undefined;
    try {
      freeMb = (deps.freeDiskMb ?? statfsFreeMb)(plan.dir);
    } catch {
      freeMb = undefined;
    }
    return {
      services: h.services,
      versions: Object.fromEntries(plan.services.map((s) => [s.id, { digest: s.digest }])),
      ports: plan.services.flatMap((s) => s.ports.filter((p) => p.protocol === "tcp").map((p) => ({ service: s.id, port: p.host, host: "127.0.0.1" as const }))),
      ...(freeMb !== undefined ? { disk: { freeMb } } : {}),
    };
  };

  const diskGuard = (dir: string, needMb: number) => {
    const free = (deps.freeDiskMb ?? statfsFreeMb)(dir);
    if (free - needMb < deps.config.minFreeDiskMb) {
      throw new StepFailure(
        `not enough disk: ${free} MB free, the installation declares ${needMb} MB and the computer keeps ${deps.config.minFreeDiskMb} MB free`
      );
    }
  };

  const cleanup = async () => {
    for (const s of [...started].reverse()) {
      try {
        await deps.runtime.down(s.project, s.file);
        cleanedUp.push(`containers and network of ${s.project}`);
      } catch (err) {
        deps.log(`job ${job.id}: cleanup of ${s.project} failed: ${(err as Error).message}`);
        cleanedUp.push(`FAILED to remove ${s.project}: ${(err as Error).message}`.slice(0, 300));
      }
    }
    for (const d of [...madeDirs].reverse()) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
        cleanedUp.push(d);
      } catch (err) {
        cleanedUp.push(`FAILED to remove ${d}: ${(err as Error).message}`.slice(0, 300));
      }
    }
  };

  /** The health report. Never sent once the lease is gone; a failed send is logged, not the job's failure. */
  const sendReport = async (plan: InstallationPlan, h: HealthResult) => {
    assertHeld();
    const log = await collectLog();
    try {
      await deps.hub.report(job, { health: healthReport(plan, h), ...(log ? { log } : {}) });
    } catch (err) {
      if (err instanceof HostLeaseLostError) {
        lost = true;
        throw new LeaseGone();
      }
      deps.log(`job ${job.id}: report failed: ${(err as Error).message}`);
    }
  };

  const onAbort = () => stop.abort();
  deps.signal?.addEventListener("abort", onAbort);

  await beat();
  if (lost) {
    deps.signal?.removeEventListener("abort", onAbort);
    return null;
  }
  const timer = setInterval(() => void beat(), heartbeatEvery);

  let verdict: FinishBody["status"] = "done";
  let infraReason: string | undefined;
  let contractOutput: Record<string, unknown> | undefined;
  const ctx = {
    installationId: job.installation.id,
    installRoot: deps.config.installRoot,
    digests: job.installation.digests,
    user: deps.config.user,
    allowDeclaredEgress: deps.config.allowDeclaredEgress,
    maxLimits: deps.config.maxLimits,
  };

  let toolCheck: ToolCheck | undefined;
  /** What the tool says about itself (`state.json`), for the finish. */
  let toolState: HostToolState | undefined;
  /** A hosted verb's outputs, uploaded (or why not): the finish carries them. */
  let verbFiles: HostJobFile[] | undefined;
  /** A read job's confinement, said in its finish (`none`: it was refused). */
  let readConfinement: ReadConfinement | undefined;
  const kind = installationKind(job);

  try {
    try {
      if (job.kind !== "provider_op" && job.kind !== "verb" && kind === null) {
        throw new StepFailure("the approved manifest declares both services and install steps, or neither: refused");
      }
      if (kind === "tool" && (job.kind === "install" || job.kind === "update" || job.kind === "remove" || job.kind === "verify")) {
        const read = await step("check the approved manifest", async () => {
          const m = readComputerManifest(job.installation.manifest, job.installation.capabilityKey);
          if ("error" in m) throw new StepFailure(m.error);
          return { ...m, version: job.installation.capabilityVersion ?? m.version };
        });
        const tctx: RunContext = deps.toolContext?.() ?? defaultContext({ interactive: false, say: (l) => deps.log(`job ${job.id}: ${l}`) });
        // Its settings, folders and login item (tool-setup.ts), read and filled
        // BEFORE anything runs: a refusal there changes nothing on this computer.
        const setupInput: ToolSetupInput = {
          capabilityKey: job.installation.capabilityKey,
          manifest: job.installation.manifest ?? {},
          ...(job.installation.settings !== undefined ? { settings: job.installation.settings } : {}),
          ...(job.installation.settingsVersion !== undefined ? { settingsVersion: job.installation.settingsVersion } : {}),
          ...(job.installation.locations !== undefined ? { locations: job.installation.locations } : {}),
        };
        const setupCtx: ToolSetupContext = { os: tctx.os, values: tctx.values, run: tctx.run ?? runProcess, ...(tctx.uid !== undefined ? { uid: tctx.uid } : {}) };
        let setup: ToolSetupPlan | null = null;
        if (job.kind !== "remove" && hasToolSetup(setupInput, setupCtx)) {
          setup = await step("check the settings and the login item", async () => planToolSetup(setupInput, setupCtx));
        }
        // A remove refuses a login item file Synap did not write before anything runs, too.
        if (job.kind === "remove" && removeHasLoginItem(setupInput, setupCtx)) {
          await step("check the login item", async () => checkRemovable(setupInput, setupCtx));
        }
        await goRunning();
        const toolStarted = Date.now();
        if (job.kind === "remove") {
          // The login item stops before its program is removed.
          try {
            await stopToolLoginItem(setupInput, setupCtx, steps);
          } catch (err) {
            throw new StepFailure((err as Error).message);
          }
        }
        const r =
          job.kind === "remove" ? await removeTool(read, tctx) : job.kind === "verify" ? await verifyTool(read, tctx) : await installTool(read, tctx);
        assertHeld();
        steps.push(...r.steps);
        toolCheck = r.check;
        deps.log(`job ${job.id}: ${r.message}`);
        let setupProblem: string | null = null;
        // A state written before the old program was gone is not the new program's word.
        let stateSince = toolStarted;
        /** The person turned the login item off: the tool reads paused, never re-enabled. */
        let turnedOff = false;
        if (r.status === "installed" || r.status === "drifted") {
          try {
            if (setup && job.kind === "verify") {
              const v = await verifyToolSetup(setup, setupCtx, steps);
              setupProblem = v.problem;
              turnedOff = !!v.turnedOff;
            } else if (setup) {
              const applied = await applyToolSetup(setup, setupCtx, steps);
              turnedOff = applied.disabled;
              if (applied.startedAt !== undefined) stateSince = applied.startedAt;
            }
          } catch (err) {
            setupProblem = (err as Error).message;
          }
          assertHeld();
        }
        if (r.status === "removed" && tctx.values.tools) removeToolFiles(setupInput, setupCtx, steps);
        // What the tool says about itself: on a verify whatever it last wrote;
        // after an install or an update only what the NEW program wrote; never on a remove.
        if (turnedOff) toolState = turnedOffState(tctx.os);
        else if (job.kind !== "remove" && tctx.values.tools && capabilityKeyOk(job.installation.capabilityKey)) {
          const said = readToolState(stateFileOf(tctx.values, job.installation.capabilityKey), job.kind === "verify" ? undefined : stateSince);
          if (said.problem) deps.log(`job ${job.id}: ${said.problem}`);
          toolState = said.state;
        }
        // Drift (a working tool outside the manifest's range) is the pod's to derive from the version reported.
        if (r.status !== "installed" && r.status !== "drifted" && r.status !== "removed") {
          // The finish says why in the step that failed (a check that "failed" has no detail of its own).
          const failed = steps.find((x) => !x.ok);
          if (failed && !failed.detail) failed.detail = r.message.slice(0, 1000);
          throw new StepFailure(r.message);
        }
        if (setupProblem) throw new StepFailure(`${read.name} works, but ${setupProblem}`);
      } else
      switch (job.kind) {
        case "verify": {
          const plan = await step("check the approved manifest", async () => planInstallation(job.installation.manifest, ctx));
          logProject = plan.project;
          if (!fs.existsSync(plan.composeFile)) throw new StepFailure("this installation is not on this computer: nothing to check");
          await goRunning();
          const health = await step("health", async () => {
            const h = await waitHealthy(plan, healthDeps, clocks.healthMs);
            assertGoing();
            return h;
          });
          await sendReport(plan, health);
          if (!health.healthy) throw new StepFailure(`not healthy: ${unhealthySummary(health)}`);
          break;
        }

        case "install": {
          const plan = await step("check the approved manifest", async () => planInstallation(job.installation.manifest, ctx));
          logProject = plan.project;
          logSecrets = [...logSecrets, ...plan.services.flatMap((s) => secretValues(s.env))];
          if (fs.existsSync(plan.composeFile)) throw new StepFailure(`${plan.composeFile} exists: this installation is already on this computer`);
          await step("disk", async () => diskGuard(plan.dir, plan.services.reduce((n, s) => n + s.limits.diskMb, 0)));
          await step("write compose", async () => {
            const made = writeInstallation(plan, ctx);
            // A fresh folder goes whole on a failure; a folder kept from an earlier removal keeps its data.
            if (made.includes(plan.dir)) madeDirs.push(plan.dir);
            else madeDirs.push(...made, plan.composeFile);
          });
          await step("images by digest", () => ensureImages([...new Set(plan.services.map((s) => s.image))]));
          await goRunning();
          started.push({ project: plan.project, file: plan.composeFile });
          await step("start", () => withTimeout(deps.runtime.up(plan), clocks.startMs, "starting the containers"));
          const health = await step("health", async () => {
            const h = await waitHealthy(plan, healthDeps, clocks.healthMs);
            assertGoing();
            if (!h.healthy) throw new StepFailure(`not healthy within ${Math.round(clocks.healthMs / 1000)} s: ${unhealthySummary(h)}`, "timeout");
            return h;
          });
          await sendReport(plan, health);
          break;
        }

        case "update": {
          const plan = await step("check the approved manifest", async () => planInstallation(job.installation.manifest, ctx));
          logProject = plan.project;
          logSecrets = [...logSecrets, ...plan.services.flatMap((s) => secretValues(s.env))];
          const previous = fs.existsSync(plan.composeFile) ? fs.readFileSync(plan.composeFile, "utf8") : null;
          if (previous === null) throw new StepFailure("this installation is not on this computer: nothing to update");
          await step("images by digest", () => ensureImages([...new Set(plan.services.map((s) => s.image))]));
          await goRunning();
          await step("write compose", async () => {
            writeInstallation(plan, ctx);
          });
          try {
            await step("start the new version", () => withTimeout(deps.runtime.up(plan), clocks.startMs, "starting the containers"));
            const health = await step("health", async () => {
              const h = await waitHealthy(plan, healthDeps, clocks.healthMs);
              assertGoing();
              if (!h.healthy) throw new StepFailure(`the new version is not healthy: ${unhealthySummary(h)}`);
              return h;
            });
            await sendReport(plan, health);
          } catch (err) {
            if (err instanceof LeaseGone) throw err;
            // Roll back: the previous compose file, started again. The update failed; the old version runs.
            fs.writeFileSync(plan.composeFile, previous, { mode: 0o640 });
            // empty-ok: a failed rollback is recorded as its own failed step; the job ends with the update's own error.
            await step("roll back to the previous version", () => withTimeout(deps.runtime.up(plan), clocks.startMs, "the rollback")).catch(() => {});
            throw err;
          }
          break;
        }

        case "remove": {
          const dir = path.join(deps.config.installRoot, job.installation.id);
          const composeFile = path.join(dir, "compose.yaml");
          const project = `synap-${job.installation.id.replace(/-/g, "").slice(0, 12)}`;
          logProject = project;
          await goRunning();
          await step("stop and remove the containers", () => deps.runtime.down(project, composeFile));
          cleanedUp.push(`containers and network of ${project}`);
          const keepData = job.spec?.keepData !== false;
          await step(keepData ? "remove the compose file and scratch (data kept)" : "remove the installation folder", async () => {
            if (keepData) {
              fs.rmSync(composeFile, { force: true });
              fs.rmSync(path.join(dir, "scratch"), { recursive: true, force: true });
              cleanedUp.push(composeFile, path.join(dir, "scratch"));
            } else {
              fs.rmSync(dir, { recursive: true, force: true });
              cleanedUp.push(dir);
            }
          });
          break;
        }

        case "provider_op": {
          let plan: ProviderPlan | null = null;
          try {
            const spec = await step("check the op", async () => parseProviderOp(job));
            plan = await step(`plan ${spec.provider} ${spec.op}`, async () => planProviderOp(job, spec, deps.config));
            const p = plan;
            logProject = p.project;
            if (spec.op === "create") {
              const fresh = !fs.existsSync(p.composeFile);
              await step("write compose", async () => {
                const made = writeProviderPlan(p);
                if (fresh) madeDirs.push(p.dir);
                return made;
              });
              await step("images by digest", () => ensureImages(p.images));
              await goRunning();
              started.push({ project: p.project, file: p.composeFile });
              await step("start", () => withTimeout(deps.runtime.up(p.asInstallation), clocks.startMs, "starting the provider"));
              const live = await step("live", async () => {
                const deadline = now() + clocks.healthMs;
                let r = await probeBinding(p, deps.runtime, deps.fetchImpl);
                while (!r.live && now() < deadline && !stop.signal.aborted) {
                  await (deps.sleep ?? realSleep)(deps.healthIntervalMs ?? 2_000);
                  r = await probeBinding(p, deps.runtime, deps.fetchImpl);
                }
                assertGoing();
                if (!r.live) throw new StepFailure(`not live within ${Math.round(clocks.healthMs / 1000)} s: ${r.detail}`, "timeout");
                return r;
              });
              contractOutput = output("live", p, live.detail, new Date(now()));
            } else if (spec.op === "status") {
              await goRunning();
              const r = await step("probe", () => probeBinding(p, deps.runtime, deps.fetchImpl));
              contractOutput = output(r.live ? "live" : "degraded", p, r.detail, new Date(now()));
            } else {
              await goRunning();
              await step("stop and remove the provider", () => deps.runtime.down(p.project, p.composeFile));
              fs.rmSync(p.dir, { recursive: true, force: true });
              cleanedUp.push(`containers of ${p.project}`, p.dir);
              contractOutput = output("revoked", p, "revoked", new Date(now()));
            }
          } catch (err) {
            if (!(err instanceof LeaseGone)) contractOutput = output("failed", plan, (err as Error).message.slice(0, 500), new Date(now()));
            throw err;
          }
          break;
        }

        case "verb": {
          const tctx: RunContext = deps.toolContext?.() ?? defaultContext({ interactive: false });
          // Every job of a tool brings its locations.json to this lease's (a library made since the install).
          if (kind === "tool") {
            await refreshLocations(
              { capabilityKey: job.installation.capabilityKey, locations: job.installation.locations },
              tctx.values,
              steps,
              job.installation.locations !== undefined
            );
          }
          // A BUILT-IN capability (backend#1680): run here, natively, never a
          // manifest recipe or a program. Its answer is one JSON object.
          if (job.spec?.builtin !== undefined) {
            if (job.spec.builtin !== COMPUTER_FILES_CAPABILITY) throw new StepFailure(`this runner has no built-in capability ${JSON.stringify(job.spec.builtin)}: update synap`);
            const home = tctx.values.home ?? os.homedir();
            const { recipe } = await step("check the built-in job", async () => checkComputerFilesJob(job, home));
            await goRunning();
            const r = await step(`computer-files ${recipe}`, async () => {
              const out = runComputerFiles(job, { home, os: tctx.os });
              deps.log(`job ${job.id}: ${out.detail}`);
              return out;
            });
            const last = steps[steps.length - 1];
            if (last) last.detail = r.detail.slice(0, 1000);
            contractOutput = readRecipeOutput(JSON.stringify(r.answer));
            break;
          }
          // A recipe of a tool installed here (recipe-run.ts): the RUNNING
          // heartbeat comes once the inputs are down and before the first step.
          // The tool's prerequisites' pinned programs come first on PATH (a
          // recipe step that calls a bare `ffmpeg` gets the approved one).
          const approved = readComputerManifest(job.installation.manifest ?? {}, job.installation.capabilityKey);
          const env = "error" in approved ? tctx.env : await envWithPrerequisites(approved, tctx);
          // A read runs confined or is refused (recipe-run.ts); a write runs as it always did.
          const confinement = isReadJob(job) ? await (deps.readConfinement ?? thisComputerReadConfinement)() : undefined;
          try {
            const r = await runRecipe(job, {
              hub: deps.hub,
              os: tctx.os,
              values: tctx.values,
              env,
              ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl as RecipeRunDeps["fetchImpl"] } : {}),
              ...(tctx.run ? { run: tctx.run } : {}),
              signal: stop.signal,
              beforeSteps: goRunning,
              assertGoing,
              ...(deps.workRoot ? { workRoot: deps.workRoot } : {}),
              secrets: deps.secrets,
              log: (l) => deps.log(`job ${job.id}: ${l}`),
              ...(confinement ? { confinement } : {}),
            });
            steps.push(...r.steps);
            verbFiles = r.files;
            readConfinement = r.readConfinement;
            // A READ recipe's answer is what it printed (Libraries P3: the pod
            // waits up to 10 s for it and hands it to the agent that asked).
            // A WRITE recipe that prints a JSON answer sends it too (a library's
            // `library-add` prints the row it indexed, which the pod's
            // `library.add` door confirms to the device: finding af2e24e1);
            // one that prints nothing, or plain text, answers with its files.
            const answer = recipeAnswer(job.spec?.effect, answerModeOf(job), r.stdout);
            if (answer) contractOutput = answer;
            deps.log(`job ${job.id}: ${r.message}`);
          } catch (err) {
            const partial = err instanceof RecipeFailure ? err : undefined;
            if (partial?.steps) steps.push(...partial.steps);
            // What confined it, or `none` when it was refused for want of a sandbox that holds.
            readConfinement = partial?.readConfinement;
            if (partial?.files) verbFiles = partial.files;
            if (err instanceof LeaseGone || err instanceof StepFailure) throw err;
            if (err instanceof HostLeaseLostError) {
              lost = true;
              throw new LeaseGone();
            }
            if (lost) throw new LeaseGone();
            if (stopped) throw new StepFailure("a person asked to stop this job", "stopped");
            if (deps.signal?.aborted) throw new StepFailure("the host runner was stopped mid-job", "infra");
            throw new StepFailure((err as Error).message.slice(0, 1000));
          }
          break;
        }

        default:
          throw new StepFailure(`unknown job kind "${String((job as { kind: unknown }).kind)}"`);
      }
    } catch (err) {
      if (err instanceof LeaseGone || lost) throw new LeaseGone();
      verdict = err instanceof StepFailure ? err.verdict : "failed";
      if (verdict === "infra") infraReason = (err as Error).message;
      if (!steps.some((s) => !s.ok)) steps.push({ name: "job", ok: false, detail: (err as Error).message.slice(0, 1000) });
      deps.log(`job ${job.id}: ${verdict}: ${(err as Error).message}`);
      await cleanup();
    }
  } catch (err) {
    // The lease is gone: remove what this job started, and say nothing more to the pod.
    clearInterval(timer);
    deps.signal?.removeEventListener("abort", onAbort);
    await cleanup();
    if (err instanceof LeaseGone) {
      deps.log(`job ${job.id}: lease lost; cleaned up (${cleanedUp.length} item(s)), not reported`);
      return null;
    }
    throw err;
  }

  clearInterval(timer);
  deps.signal?.removeEventListener("abort", onAbort);
  if (!held()) {
    deps.log(`job ${job.id}: the lease ran out before the finish; cleaning up, not reported`);
    if (verdict === "done") await cleanup();
    return null;
  }
  const log = await collectLog();
  // Inside the pod's limits: a finish it refuses is an outcome it never learns
  // (a tool installed and checked, then installed again by the self-heal).
  let body: Omit<FinishBody, "leaseId"> = fitFinishBody({
    status: verdict,
    durationMs: now() - startedAt,
    ...(infraReason ? { infraReason } : {}),
    steps,
    ...(log ? { log } : {}),
    ...(contractOutput ? { output: contractOutput } : {}),
    ...(cleanedUp.length ? { cleanedUp } : {}),
    ...(toolCheck ?? {}),
    ...(toolState ? { toolState } : {}),
    ...(verbFiles?.length ? { files: verbFiles } : {}),
    ...(readConfinement ? { readConfinement } : {}),
  });
  try {
    try {
      await deps.hub.finish(job, body);
    } catch (err) {
      if (!(err instanceof HostRequestRefusedError)) throw err;
      // Refused as malformed: send the outcome alone (verdict, check, a verb's files), once.
      deps.log(`job ${job.id}: ${err.message}; finishing again with the outcome only (steps and log are in this computer's log)`);
      // The tool's own state goes too: if it is what the pod refused, the outcome still lands.
      const { steps: _s, log: _l, output: _o, cleanedUp: _c, toolState: _t, ...outcome } = body;
      body = outcome;
      await deps.hub.finish(job, body);
    }
    deps.log(`job ${job.id}: finished ${verdict}`);
  } catch (err) {
    if (err instanceof HostLeaseLostError) {
      deps.log(`job ${job.id}: ${err.message} at the finish`);
      return null;
    }
    throw err;
  }
  return { leaseId: job.leaseId, ...body };
}

export interface ServeOptions {
  idleMs: number;
  errorWaitMs: number;
  /**
   * How long to wait after the pod said this computer may not lease before
   * asking again (default {@link HOST_CLOSED_WAIT_MS}, 5 min): the person
   * opens the door on the pod, and the runner finds it open at its next ask.
   */
  closedWaitMs?: number;
  /**
   * How long the pod may hold an empty lease open for a job to arrive
   * (default {@link HOST_LEASE_WAIT_SECONDS}; 0 = never). A pod that held it
   * open is asked again at once: a job queued while it waited starts in about
   * a second instead of at the next `idleMs` pass. A pod that answered at once
   * (one that does not know the wait) is asked again after `idleMs`, as before.
   */
  leaseWaitSeconds?: number;
  once?: boolean;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  /**
   * One host runner per computer: several workers (one per agent) share it.
   * Answers a release, or undefined when another process on this computer
   * holds it (this pass then leases nothing).
   */
  lock?: () => (() => void) | undefined;
  /**
   * Another host runner on this computer takes its jobs (the waker's:
   * `wakerRunsHostJobs`): asked before each pass; while it answers why, this
   * runner leases nothing (said once, and again when it lets go).
   */
  yieldTo?: () => string | null;
}

/** Lease and work jobs until the signal aborts (or one pass with `once`). */
/**
 * A read recipe's stdout as the finish's `output`: at most
 * {@link HOST_VERB_STDOUT_CAP} UTF-8 bytes, its START kept (a JSON answer cut
 * at the end is said so with `truncated`, never passed off as whole).
 */
export function readRecipeOutput(stdout: string): { stdout: string; truncated?: true } {
  const kept = capLogEnd(stdout, "head", HOST_VERB_STDOUT_CAP);
  return Buffer.byteLength(stdout, "utf8") > HOST_VERB_STDOUT_CAP ? { stdout: kept, truncated: true } : { stdout: kept };
}

/**
 * Whether a write recipe declared a JSON answer (`answer: "json"`): on the
 * job's spec when the pod forwards it (the way `effect` travels), else on the
 * recipe in the manifest AS APPROVED that the job carries.
 */
export function answerModeOf(job: { spec?: Record<string, unknown>; installation: { manifest?: Record<string, unknown> } }): "json" | undefined {
  if (job.spec?.answer === "json") return "json";
  const name = job.spec?.recipe;
  if (typeof name !== "string") return undefined;
  const found = findRecipe(job.installation.manifest ?? {}, name);
  return "error" in found ? undefined : found.answer === "json" ? "json" : undefined;
}

/**
 * What a recipe's finish sends as `output`: a read recipe's stdout always; a
 * write recipe's ONLY when the recipe declares `answer: "json"` and printed a
 * JSON object or array, masked by shape (`redactJsonAnswer`), capped the same
 * way. Any other write recipe's stdout stays on the computer: its answer is
 * its files.
 */
export function recipeAnswer(effect: unknown, answerMode: "json" | undefined, stdout: string): { stdout: string; truncated?: true } | undefined {
  if (effect === "read") return readRecipeOutput(stdout);
  if (answerMode !== "json") return undefined;
  const answer = jsonAnswerOf(stdout);
  return answer === undefined ? undefined : readRecipeOutput(JSON.stringify(redactJsonAnswer(answer)));
}

function jsonAnswerOf(stdout: string): object | undefined {
  const text = stdout.trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON: plain text a write recipe printed is not its answer.
    return undefined;
  }
  return typeof parsed === "object" && parsed !== null ? parsed : undefined;
}

/**
 * The words of a key that name a credential (split on camelCase, `_`, `-`,
 * `.`): `tokens`, `client_secret`, `apiKey`, `credentials.pass`, `auth`.
 * NOT a bare `key`: a library row's identity is its `key` (the sha256 of the
 * clip, search_library's row shape), and masking it would break the door
 * that reads the answer. A key word only counts next to another word
 * (`apiKey`, `privateKey`, `ssh_key`, `accessKey`).
 */
const SECRET_WORDS = new Set([
  "token", "tokens", "secret", "secrets", "password", "passwords", "passwd", "pass", "passphrase", "pwd",
  "auth", "authorization", "authentication", "credential", "credentials", "cookie", "cookies",
  "session", "sessions", "jwt", "otp", "apikey", "bearer", "signature",
]);

export function isSecretKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((w) => SECRET_WORDS.has(w))) return true;
  return words.length > 1 && words.includes("key");
}

/** Credential shapes inside any string value. */
const SECRET_VALUES: RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:sk|hf|ghp|gho|ghs|ghu|ghr)[-_][A-Za-z0-9_-]{12,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/**
 * A write recipe may run a program that prints its own JSON, and only the
 * computer's KNOWN secrets are masked by value upstream (recipe-run.ts). So a
 * write answer is masked by shape, inside the parsed JSON (never by rewriting
 * the text, which would corrupt it): the WHOLE value under a credential-named
 * key, whatever its type (`{"tokens": ["a"]}`, `{"auth": {"value": "x"}}`),
 * and a credential shape anywhere in a string. A title that merely says
 * "Secret" is kept.
 */
export function redactJsonAnswer(value: unknown, key = ""): unknown {
  if (key && isSecretKey(key)) return "[redacted]";
  if (Array.isArray(value)) return value.map((v) => redactJsonAnswer(v));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJsonAnswer(v, k)]));
  }
  if (typeof value === "string") {
    let out = value;
    for (const re of SECRET_VALUES) out = out.replace(re, (m, bearer?: string) => (typeof bearer === "string" && /^Bearer/i.test(m) ? `${bearer}[redacted]` : "[redacted]"));
    return out;
  }
  return value;
}

/** The pause between two long polls the pod held open (never a spin). */
const LONG_POLL_PAUSE_MS = 250;

/** How long a closed host door waits before the runner asks the pod again (`ServeOptions.closedWaitMs`). */
export const HOST_CLOSED_WAIT_MS = 5 * 60_000;

/** The line the runner logs when a door it found closed is open again. */
export const HOST_DOOR_OPEN_AGAIN = "this computer installs from the pod again: leasing its jobs";

/** `300000` → `5 min`, `90000` → `90 s`: the closed wait as the log says it. */
function waitWords(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`;
}

export async function serveHost(deps: RunnerDeps, opts: ServeOptions): Promise<void> {
  const sleep = opts.sleep ?? realSleep;
  const waitSeconds = Math.max(0, Math.floor(opts.leaseWaitSeconds ?? HOST_LEASE_WAIT_SECONDS));
  let closedSaid: string | undefined;
  let yielded: string | undefined;
  while (!opts.signal?.aborted) {
    const other = opts.yieldTo?.() ?? null;
    if (other) {
      if (yielded === undefined) deps.log(`${other}; this runner leases nothing while it does`);
      yielded = other;
      if (opts.once) return;
      await sleep(opts.idleMs);
      continue;
    }
    if (yielded !== undefined) deps.log("no other host runner runs here now: this runner leases again");
    yielded = undefined;
    const release = opts.lock ? opts.lock() : () => {};
    if (!release) {
      if (opts.once) return;
      await sleep(opts.idleMs);
      continue;
    }
    let job: LeasedJob | null = null;
    let heldOpen = false;
    try {
      const askedAt = Date.now();
      // A runner that adds agents says so: the pod hands an `agent_add` only to a lease that names it.
      // So does one that updates synap (the waker's): the pod hands a `cli_update` only to a lease that names it.
      const jobKinds = [
        ...(deps.agentAdd ? [AGENT_ADD_JOB_KIND] : []),
        ...(deps.cliUpdate ? [CLI_UPDATE_JOB_KIND] : []),
        ...(deps.scriptOnce ? [SCRIPT_ONCE_JOB_KIND] : []),
      ];
      const leaseOpts = { ...(waitSeconds > 0 ? { waitSeconds } : {}), ...(jobKinds.length ? { jobKinds } : {}) };
      job = Object.keys(leaseOpts).length ? await deps.hub.lease(undefined, leaseOpts) : await deps.hub.lease();
      // Held open for a good part of the wait: the pod long-polls, so ask again now.
      heldOpen = waitSeconds > 0 && Date.now() - askedAt >= Math.min(5_000, (waitSeconds * 1000) / 2);
      if (closedSaid !== undefined) deps.log(HOST_DOOR_OPEN_AGAIN);
      closedSaid = undefined;
      if (job) {
        deps.log(`leased job ${job.id} (${job.kind}${job.kind === AGENT_ADD_JOB_KIND ? `, ${job.spec.templateSlug}` : job.kind === CLI_UPDATE_JOB_KIND || job.kind === SCRIPT_ONCE_JOB_KIND ? "" : `, ${job.installation.capabilityKey}`})`);
        await runJob(job, { ...deps, signal: opts.signal });
      }
    } catch (err) {
      if (err instanceof HostDoorClosedError) {
        // The pod's own refusal, said the first time and whenever it changes, never every pass:
        // the person changes this on the pod. The runner keeps asking on a slow clock, and says so.
        const closedWait = opts.closedWaitMs ?? HOST_CLOSED_WAIT_MS;
        if (closedSaid !== err.message) deps.log(opts.once ? err.message : `${err.message}; asking again every ${waitWords(closedWait)}`);
        closedSaid = err.message;
        if (opts.once) throw err;
        release();
        await sleep(closedWait);
        continue;
      }
      deps.log(`error: ${(err as Error).message}`);
      if (opts.once) throw err;
      release();
      await sleep(opts.errorWaitMs);
      continue;
    } finally {
      release();
    }
    if (opts.once) return;
    if (!job) await sleep(heldOpen ? Math.min(opts.idleMs, LONG_POLL_PAUSE_MS) : opts.idleMs);
  }
}

/** The host runner's lock file on this computer (`serveHost`'s `lock`). A dead holder's lock is taken over. */
export function takeHostLock(file: string): (() => void) | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const fd = fs.openSync(file, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch {
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    let alive = false;
    try {
      if (pid && pid !== process.pid) process.kill(pid, 0);
      alive = !!pid && pid !== process.pid;
    } catch {
      alive = false;
    }
    if (alive) return undefined;
    fs.writeFileSync(file, String(process.pid));
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (fs.readFileSync(file, "utf8").trim() === String(process.pid)) fs.unlinkSync(file);
    } catch {
      /* already gone */
    }
  };
}
