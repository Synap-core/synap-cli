/**
 * synap update
 *
 * Installs the newest CLI for good (`npm install -g @synap-core/cli@latest`,
 * under the npm prefix of the synap the waker's service runs, and says so),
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
 *
 * The same update runs without a terminal (plan d8d386c6 §2): from pod admin's
 * "Update now" (the waker's host job `cli_update`, lib/host/cli-update.ts),
 * and on its own when the pod refuses this synap as too old and the person
 * switched "Update automatically" on (`runAutoUpdate`, at most once an hour).
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log, banner } from "../utils/logger.js";
import { writeSecretFile } from "../lib/atomic-file.js";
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
   * and synap paths; answers its exit code (null: not found). `prefix`: the npm
   * prefix it was installed under (null: npm's default).
   */
  refreshWaker: (args: string[], prefix?: string | null) => Promise<number | null>;
  say?: (line: string) => void;
  warn?: (line: string) => void;
  /** The version npm just installed (under `prefix`, null: npm's default), or null when it cannot be read. */
  installedVersion?: (prefix?: string | null) => Promise<string | null>;
  /**
   * Called once the new synap is installed, BEFORE the waker's service is
   * rewritten and restarted (the restart ends the waker, and a host job it runs
   * with it): what the `cli_update` job reports its result from.
   */
  onInstalled?: (version: string | null) => Promise<void>;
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

  const { installedWakerOptions, restartWakerService, wakerInstallArgs, wakerServiceFile, wakerServiceSynap, WAKER_LABEL, WAKER_UNIT } = await import("./waker.js");
  // The synap updated is the one the waker's service runs (it keeps this computer working without a terminal),
  // under its own npm prefix; with no service, this one. Never another install npm happens to find first.
  const { describeInstall, installName, removeInstallCommand, sameInstall } = await import("../lib/synap-installs.js");
  let serviceSynap: string | null = null;
  try {
    serviceSynap = await wakerServiceSynap(d.service.home, d.service.platform);
  } catch (err) {
    warn(`Which synap the waker's service runs could not be read (${(err as Error).message}): this one is updated.`);
  }
  const self = describeInstall(d.synapPath);
  const ofService = serviceSynap ? describeInstall(serviceSynap) : null;
  const target = ofService ?? self;
  const prefix = target?.prefix ?? null;
  const args = ["install", "-g", ...(prefix ? ["--prefix", prefix] : []), CLI_LATEST];
  say(ofService ? `Updating the synap the waker's service runs, ${installName(ofService)}: npm ${args.join(" ")}` : `Installing the newest synap: npm ${args.join(" ")}`);
  if (self && ofService && !sameInstall(self, ofService)) {
    warn(`This synap, ${installName(self)}, is another install than the one the waker's service runs; it is not updated. Keep the one the waker's service runs and remove this one: ${removeInstallCommand(self)}`);
  }
  const code = await d.npm(args);
  if (code !== 0) {
    warn(`npm ${args.join(" ")} failed (${code === null ? "it did not start" : `exit ${code}`}): nothing was restarted.`);
    return 1;
  }
  if (d.onInstalled) await d.onInstalled(d.installedVersion ? await d.installedVersion(prefix) : null);

  if (wakerServiceFile(d.service.home, d.service.platform)) {
    // The service keeps what it was installed with (its --protocols): read back from its file.
    const installed = await installedWakerOptions(d.service.home, d.service.platform);
    if (installed.problem) warn(`The waker's ${installed.problem}.`);
    const refreshed = await d.refreshWaker(wakerInstallArgs(installed.options), prefix);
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

/** npm's global prefix (`npm prefix -g`), or null. */
function npmGlobalPrefix(): Promise<string | null> {
  return new Promise((resolve) =>
    execFile("npm", ["prefix", "-g"], { timeout: 30_000 }, (err, stdout) => resolve(err ? null : String(stdout).trim() || null))
  );
}

/** The update's real doors on this computer: npm, the services, the newly installed synap. */
export async function liveUpdateDeps(): Promise<UpdateDeps> {
  const ws = await import("./worker-service.js");
  return {
    synapPath: path.resolve(process.argv[1] ?? ""),
    service: ws.liveDeps(),
    npm: (args) => run("npm", args),
    // The synap npm just installed: `<npm prefix -g>/bin/synap` (Mac, Linux), never this process's own path.
    refreshWaker: async (args, under) => {
      const prefix = under ?? (await npmGlobalPrefix());
      const bin = prefix ? path.join(prefix, "bin", "synap") : null;
      return bin && fs.existsSync(bin) ? run(bin, args) : null;
    },
    installedVersion: async (under) => {
      const prefix = under ?? (await npmGlobalPrefix());
      if (!prefix) return null;
      // The bin npm just linked, read as every install is (`describeInstall`).
      const { describeInstall } = await import("../lib/synap-installs.js");
      return describeInstall(path.join(prefix, "bin", "synap"))?.version ?? null;
    },
  };
}

export async function update(): Promise<void> {
  banner();
  log.heading("Update");
  const code = await runUpdate(await liveUpdateDeps());
  log.blank();
  if (code !== 0) process.exit(code);
}

let updateChain: Promise<unknown> = Promise.resolve();
/**
 * `runUpdate`, one at a time in this process: "Update now" (`cli_update`) and
 * the automatic update never run two `npm install -g` at once.
 */
export function runUpdateLocked(d: UpdateDeps): Promise<number> {
  const next = updateChain.then(() => runUpdate(d));
  // empty-ok: only the queue's link; the caller awaits `next` and gets its failure itself.
  updateChain = next.catch(() => undefined);
  return next;
}

/** An automatic update runs at most this often on a computer. */
export const AUTO_UPDATE_EVERY_MS = 60 * 60_000;

/** Where the last automatic update's start is kept: a waker restarted by that update must not run another at once. */
export function autoUpdateFile(home: string): string {
  return path.join(home, ".synap", "waker", "auto-update.json");
}

/**
 * The automatic update (the person's "Update automatically" is on and the pod
 * refused this synap as too old): `synap update`, unless one started less than
 * {@link AUTO_UPDATE_EVERY_MS} ago, or while work runs on this computer
 * (`busy`: the restart would stop it; tried again at the next refusal). Its
 * start is written BEFORE it runs: the update restarts the waker that runs it.
 */
export async function runAutoUpdate(d: {
  home: string;
  now?: () => number;
  update: () => Promise<number>;
  say: (line: string) => void;
  /** What runs on this computer now, or null when nothing does. */
  busy?: () => string | null;
}): Promise<"ran" | "not-due" | "busy"> {
  if (d.busy?.()) return "busy";
  const now = (d.now ?? Date.now)();
  const file = autoUpdateFile(d.home);
  let last = 0;
  try {
    const at = (JSON.parse(fs.readFileSync(file, "utf8")) as { at?: unknown }).at;
    if (typeof at === "number") last = at;
  } catch {
    // No earlier automatic update here.
  }
  if (now - last < AUTO_UPDATE_EVERY_MS) return "not-due";
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeSecretFile(file, JSON.stringify({ at: now }));
  d.say("updating synap on its own (\"Update automatically\" is on for this computer)");
  const code = await d.update();
  if (code !== 0) d.say(`the automatic update did not finish (exit ${code}); it is tried again in an hour, or run \`synap update\``);
  return "ran";
}
