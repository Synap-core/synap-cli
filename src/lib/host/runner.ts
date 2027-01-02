/**
 * The host runner, wired for this computer: the pod's host-job doors with the
 * COMPUTER's own key, Docker for services, the per-OS steps for tools. One
 * runner per computer (reconciliation f75fbb48 §3.3): `synap waker` runs it
 * beside its poll (and only its runner adds agents: `agent_add`), `synap
 * worker` beside the agent's own work, `synap worker --host-only` alone (a
 * server's `synap-host` user), and `synap tools` runs a pass of it at the
 * keyboard. Several of them on one computer share it through a lock file.
 */

import os from "node:os";
import path from "node:path";
import { liveAgentAddContext } from "./agent-add.js";
import { liveScriptOnceContext } from "./script-once.js";
import { createDockerRuntime } from "./compose.js";
import { thisComputerReadConfinement, type ConfinementProbe } from "./confine.js";
import { readHostConfig } from "./config.js";
import { serveHost, statfsFreeMb, takeHostLock, type RunnerDeps, type ServeOptions } from "./lease.js";
import type { RunContext } from "./tool-run.js";
import type { CliUpdateContext } from "./cli-update.js";
import { createDeviceReporter, type DeviceManifest, type DeviceReporter } from "../device-manifest.js";
import { createHostHub } from "./wire.js";

export const hostLockFile = (): string => path.join(os.homedir(), ".synap", "host", "runner.lock");

export interface HostRunnerOptions {
  podUrl: string;
  /** This computer's own key (enrolment); never an agent's or the person's. */
  computerKey: string;
  /** The host config file (`--host-config`); default /etc/synap-host/config.json when present. */
  hostConfig?: string;
  /**
   * This runner adds agents from pod admin (`agent_add`): its lease names the
   * kind, and the job runs here (`agent-add.ts`). The waker's runner only: an
   * agent is added once per computer, by the process that also wakes it.
   */
  addsAgents?: boolean;
  /** How this runner updates synap (`cli_update`): the waker's runner only, which the update restarts. */
  cliUpdate?: CliUpdateContext;
  log: (line: string) => void;
  toolContext?: () => RunContext;
  /** The process's device reporter, whose manifest rides each lease (its probe cache is shared with the process's own reports). */
  device?: Pick<DeviceReporter, "manifest">;
  /** How this computer confines a read-only recipe (default: probed once per process). */
  readConfinement?: () => Promise<ConfinementProbe>;
}

/**
 * The manifest a lease carries: the device's, plus how this runner confines a
 * read (`readConfinement`), so the pod knows which computers run reads in a
 * sandbox and which refuse them.
 */
export async function leaseManifest(
  device: Pick<DeviceReporter, "manifest">,
  readConfinement: () => Promise<ConfinementProbe>
): Promise<DeviceManifest | undefined> {
  const [m, c] = await Promise.all([device.manifest({ hostsServices: true }), readConfinement()]);
  return m ? { ...m, readConfinement: c.kind } : undefined;
}

export function createHostRunner(o: HostRunnerOptions): RunnerDeps {
  const device = o.device ?? createDeviceReporter({ reporter: "host" });
  const readConfinement = o.readConfinement ?? thisComputerReadConfinement;
  return {
    // The pod files every lease under the reporter `host`: these are the host runner's own capabilities.
    hub: createHostHub({ podUrl: o.podUrl, apiKey: o.computerKey }, fetch, () => leaseManifest(device, readConfinement)),
    readConfinement,
    runtime: createDockerRuntime(),
    config: readHostConfig(o.hostConfig),
    log: o.log,
    secrets: [o.computerKey],
    ...(o.toolContext ? { toolContext: o.toolContext } : {}),
    ...(o.addsAgents ? { agentAdd: liveAgentAddContext(o.podUrl, o.computerKey), scriptOnce: liveScriptOnceContext(o.podUrl, o.computerKey) } : {}),
    ...(o.cliUpdate ? { cliUpdate: o.cliUpdate } : {}),
  };
}

/** The line a runner says when it starts. */
export function hostRunnerLine(deps: RunnerDeps, podUrl: string): string {
  const c = deps.config;
  return (
    `host runner for ${podUrl}: services in ${c.installRoot} as ${c.user}, ${statfsFreeMb(c.installRoot)} MB free (keeps ${c.minFreeDiskMb})` +
    (c.tailnetIp ? `, tailnet ${c.tailnetIp}` : "")
  );
}

/** Lease and run this computer's host jobs until `signal` aborts, under the computer's lock. */
export function runHostLoop(deps: RunnerDeps, opts: Omit<ServeOptions, "lock"> & { lockFile?: string }): Promise<void> {
  const file = opts.lockFile ?? hostLockFile();
  return serveHost(deps, { ...opts, lock: () => takeHostLock(file) });
}
