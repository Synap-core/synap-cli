/**
 * synap update
 *
 * Installs the newest CLI for good (`npm install -g @synap-core/cli@latest`),
 * then has the NEW synap rewrite the waker's service (`synap waker install`,
 * with the `--protocols` the service was installed with, is idempotent: a node
 * or synap path that moved, under nvm, is written anew)
 * and restarts it (launchctl kickstart on a Mac, systemctl --user restart on
 * Linux), so the agents it wakes and the agents a person adds from pod admin
 * run the new version (founder decision 6d3306dd: one install command, then
 * everything from pod admin). Per-agent `synap worker install` services on a
 * Mac are restarted too. It says what happens when no waker service is
 * installed. From npx's cache or from source it installs nothing: it says the
 * one global install instead.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log, banner } from "../utils/logger.js";
import type { RunCommand } from "./waker.js";
import type { ServiceDeps } from "./worker-service.js";

/** What `synap update` installs. */
export const CLI_LATEST = "@synap-core/cli@latest";

export interface UpdateDeps {
  /** The synap that runs (`process.argv[1]`). */
  synapPath: string;
  service: ServiceDeps;
  /** Runs `npm` with these args, its output on this terminal; answers its exit code (null: it did not start). */
  npm: (args: string[]) => Promise<number | null>;
  /** systemd's runner on Linux (default the real `systemctl`). */
  run?: RunCommand;
  /**
   * Runs the NEWLY installed synap with these args (`waker install` and the
   * options the service was installed with), so the service names the new node
   * and synap paths; answers its exit code (null: not found).
   */
  refreshWaker: (args: string[]) => Promise<number | null>;
  say?: (line: string) => void;
  warn?: (line: string) => void;
}

/** The update, without the process around it. Answers the exit code. */
export async function runUpdate(d: UpdateDeps): Promise<number> {
  const say = d.say ?? ((l: string) => log.info(l));
  const warn = d.warn ?? ((l: string) => log.warn(l));
  const ws = await import("./worker-service.js");
  const entryProblem = ws.checkSynapEntry(d.synapPath, "synap update");
  if (entryProblem) {
    warn(`Nothing was updated. ${entryProblem}`);
    return 1;
  }

  const args = ["install", "-g", CLI_LATEST];
  say(`Installing the newest synap: npm ${args.join(" ")}`);
  const code = await d.npm(args);
  if (code !== 0) {
    warn(`npm ${args.join(" ")} failed (${code === null ? "it did not start" : `exit ${code}`}): nothing was restarted.`);
    return 1;
  }

  const { installedWakerOptions, restartWakerService, wakerInstallArgs, wakerServiceFile, WAKER_LABEL, WAKER_UNIT } = await import("./waker.js");
  if (wakerServiceFile(d.service.home, d.service.platform)) {
    // The service keeps what it was installed with (its --protocols): read back from its file.
    const installed = await installedWakerOptions(d.service.home, d.service.platform);
    if (installed.problem) warn(`The waker's ${installed.problem}.`);
    const refreshed = await d.refreshWaker(wakerInstallArgs(installed.options));
    if (refreshed !== 0) {
      warn(
        `The new synap could not rewrite the waker's service (${refreshed === null ? "it was not found" : `exit ${refreshed}`}): it is restarted as it was installed. If node moved, run \`synap waker install\` once.`
      );
    }
  }
  let restart: Awaited<ReturnType<typeof restartWakerService>>;
  try {
    restart = await restartWakerService({ service: d.service, ...(d.run ? { run: d.run } : {}) });
  } catch (err) {
    warn(`synap is updated, but the waker did not restart: ${(err as Error).message}. It runs the new version at its next start.`);
    return 1;
  }
  const service = d.service.platform === "linux" ? `the systemd user service ${WAKER_UNIT}` : `the login service ${WAKER_LABEL}`;
  if (restart === "restarted") say(`The waker restarted on the new version (${service}).`);
  else if (restart === "stopped") say(`The waker's service (${service}) is installed but stopped: \`synap waker install\` starts it on the new version.`);
  else if (restart === "none")
    say("No waker service runs on this computer, so nothing was restarted. To have this computer wake its agents and take the agents you add in pod admin: synap waker install");
  else say(`This computer runs ${d.service.platform}: synap installs no waker service here, so nothing was restarted. Restart the waker you keep running yourself.`);

  // Per-agent worker services (Mac only) run the old code until they restart.
  const workers = await restartWorkerServices(d.service);
  if (workers.restarted.length) say(`Restarted on the new version: ${workers.restarted.join(", ")}.`);
  if (workers.failed.length) {
    warn(`Not restarted, still on the old version until they restart: ${workers.failed.join(", ")}. Run \`synap worker start\` or log out and in.`);
    return 1;
  }
  return 0;
}

/** Every loaded `synap worker install` service on this Mac, kickstarted (`-k`: the running one is replaced). */
export async function restartWorkerServices(service: ServiceDeps): Promise<{ restarted: string[]; failed: string[] }> {
  const out = { restarted: [] as string[], failed: [] as string[] };
  if (service.platform !== "darwin") return out;
  const ws = await import("./worker-service.js");
  for (const svc of ws.findServices(service.home).filter((s) => s.label.startsWith(ws.LABEL_PREFIX))) {
    if (!(await ws.printService(service, svc.label))) continue;
    const r = await ws.restartService(service, svc.label);
    (r.code === 0 ? out.restarted : out.failed).push(svc.label);
  }
  return out;
}

/** A program with its output on this terminal; its exit code (null: it did not start). */
function run(cmd: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    // npm is npm.cmd on Windows: only a shell starts it there (the args are fixed, never the person's).
    const child = spawn(cmd, args, { stdio: "inherit", shell: process.platform === "win32" && cmd === "npm" });
    child.on("error", () => resolve(null));
    child.on("close", (c) => resolve(c));
  });
}

export async function update(): Promise<void> {
  banner();
  log.heading("Update");
  const ws = await import("./worker-service.js");
  const code = await runUpdate({
    synapPath: path.resolve(process.argv[1] ?? ""),
    service: ws.liveDeps(),
    npm: (args) => run("npm", args),
    // The synap npm just installed: `<npm prefix -g>/bin/synap` (Mac, Linux), never this process's own path.
    refreshWaker: async (args) => {
      const prefix = await new Promise<string | null>((resolve) =>
        execFile("npm", ["prefix", "-g"], { timeout: 30_000 }, (err, stdout) => resolve(err ? null : String(stdout).trim() || null))
      );
      const bin = prefix ? path.join(prefix, "bin", "synap") : null;
      return bin && fs.existsSync(bin) ? run(bin, args) : null;
    },
  });
  log.blank();
  if (code !== 0) process.exit(code);
}
