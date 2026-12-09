/**
 * synap update
 *
 * Installs the newest CLI for good (`npm install -g @synap-core/cli@latest`),
 * then restarts this computer's waker service on it (launchctl kickstart on a
 * Mac, systemctl --user restart on Linux), so the agents it wakes and the
 * agents a person adds from pod admin run the new version (founder decision
 * 6d3306dd: one install command, then everything from pod admin). It says
 * what happens when no waker service is installed. From npx's cache or from
 * source it installs nothing: it says the one global install instead.
 */

import { spawn } from "node:child_process";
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

  const { restartWakerService, WAKER_LABEL, WAKER_UNIT } = await import("./waker.js");
  let restart: Awaited<ReturnType<typeof restartWakerService>>;
  try {
    restart = await restartWakerService({ service: d.service, ...(d.run ? { run: d.run } : {}) });
  } catch (err) {
    warn(`synap is updated, but the waker did not restart: ${(err as Error).message}. It runs the new version at its next start.`);
    return 1;
  }
  const service = d.service.platform === "linux" ? WAKER_UNIT : WAKER_LABEL;
  if (restart === "restarted") say(`The waker restarted on the new version (${service}).`);
  else if (restart === "stopped") say(`The waker's service (${service}) is installed but stopped: \`synap waker install\` starts it on the new version.`);
  else if (restart === "none")
    say("No waker service runs on this computer, so nothing was restarted. To have this computer wake its agents and take the agents you add in pod admin: synap waker install");
  else say(`This computer runs ${d.service.platform}: synap installs no waker service here, so nothing was restarted. Restart the waker you keep running yourself.`);
  return 0;
}

export async function update(): Promise<void> {
  banner();
  log.heading("Update");
  const ws = await import("./worker-service.js");
  const code = await runUpdate({
    synapPath: path.resolve(process.argv[1] ?? ""),
    service: ws.liveDeps(),
    npm: (args) =>
      new Promise((resolve) => {
        // npm is npm.cmd on Windows: only a shell starts it there (the args are fixed, never the person's).
        const child = spawn("npm", args, { stdio: "inherit", shell: process.platform === "win32" });
        child.on("error", () => resolve(null));
        child.on("close", (c) => resolve(c));
      }),
  });
  log.blank();
  if (code !== 0) process.exit(code);
}
