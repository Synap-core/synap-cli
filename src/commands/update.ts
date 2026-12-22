/**
 * synap update
 *
 * Installs the newest CLI for good (`npm install -g @synap-core/cli@<version>`,
 * under the npm prefix of the synap the waker's service runs, and says so),
 * never an older one than the synap it updates (finding b26a6b7a: `@latest`
 * replaced a 1.13.2-next with 1.13.1). The version comes from npm's dist-tags
 * (`planUpdate`): the higher of `latest` and, for a synap on the `next`
 * channel (a prerelease), `next`; nothing newer: nothing is installed or
 * restarted. `--channel latest|next` picks one; going back to an older version
 * needs `--allow-downgrade` too.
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
import { cliBuild } from "../lib/cli-build.js";
import { compareVersions, isPrerelease } from "../lib/cli-version.js";
import type { RunCommand } from "./waker.js";
import type { ServiceDeps } from "./worker-service.js";

/** The package `synap update` installs, at the version `planUpdate` chose. */
export const CLI_PACKAGE = "@synap-core/cli";

/** npm's channels of synap: `latest` (stable) and `next` (prereleases, built from main). */
export const UPDATE_CHANNELS = ["latest", "next"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** npm's dist-tags of the package (`npm view @synap-core/cli dist-tags --json`): channel → version. */
export type DistTags = Partial<Record<string, string>>;

export type UpdatePlan =
  | { action: "install"; version: string; line: string }
  | { action: "current"; line: string }
  | { action: "refuse"; line: string };

/**
 * Which version `synap update` installs, and the one line that says why.
 * `current`: the version of the synap it updates (null: it cannot be read).
 * Without a channel: the higher of `latest` and, when `current` is a
 * prerelease (the `next` channel), `next`; never older than `current`, so an
 * unreadable `current` installs nothing (`@latest` could be the downgrade).
 * With a channel: that channel's version, older than `current` only with
 * `allowDowngrade`.
 */
export function planUpdate(o: { current: string | null; tags: DistTags; channel?: UpdateChannel; allowDowngrade?: boolean }): UpdatePlan {
  // A version that does not parse is one that cannot be read.
  const current = o.current && compareVersions(o.current, o.current) !== null ? o.current : null;
  const { latest, next } = o.tags;
  if (o.channel) {
    const want = o.tags[o.channel];
    if (!want) return { action: "refuse", line: `Nothing was updated: npm has no ${o.channel} version of synap.` };
    const cmp = current ? compareVersions(want, current) : null;
    if (cmp === 0) return { action: "current", line: `Already on the ${o.channel} version, ${want}: nothing installed, nothing restarted.` };
    if (cmp !== null && cmp < 0) {
      if (!o.allowDowngrade) {
        return {
          action: "refuse",
          line: `Nothing was updated: the ${o.channel} version, ${want}, is older than ${current} on this computer. To go back to it anyway: synap update --channel ${o.channel} --allow-downgrade`,
        };
      }
      return { action: "install", version: want, line: `Going back from ${current} to the older ${o.channel} version ${want}, as asked (--allow-downgrade).` };
    }
    return { action: "install", version: want, line: `Installing the ${o.channel} version, ${want}${current ? ` (this computer has ${current})` : ""}.` };
  }
  if (!latest) return { action: "refuse", line: "Nothing was updated: npm names no latest version of synap." };
  // Unreadable: whether latest is older cannot be told, so nothing is installed without a channel the person picks.
  if (!current) return { action: "refuse", line: "Nothing was updated: cannot tell which version is here: run `synap update --channel latest`." };
  // A computer on next stays on next until latest passes it.
  const onNext = isPrerelease(current);
  const pick = onNext && next && (compareVersions(next, latest) ?? -1) > 0 ? next : latest;
  const stayOnNext = pick !== latest;
  if ((compareVersions(pick, current) ?? 0) <= 0) {
    const newest = [`latest is ${latest}`, ...(onNext && next ? [`next is ${next}`] : [])].join(", ");
    return { action: "current", line: `Already on the newest: ${current} (${newest}). Nothing installed, nothing restarted.` };
  }
  if (stayOnNext) return { action: "install", version: pick, line: `${pick} is newer than latest ${latest}: staying on next.` };
  if (onNext) return { action: "install", version: pick, line: `latest ${latest} has passed ${current}: moving to latest.` };
  return { action: "install", version: pick, line: `Installing the latest version, ${latest} (this computer has ${current}).` };
}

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
  /**
   * The version installed under `prefix` (null: npm's default), or null when it
   * cannot be read: before npm runs, the one updated (when the install itself
   * does not say it); after, the one npm just installed.
   */
  installedVersion?: (prefix?: string | null) => Promise<string | null>;
  /** npm's dist-tags of synap, read with the npm (and `prefix`) the update uses; throws when they cannot be read. */
  distTags: (prefix?: string | null) => Promise<DistTags>;
  /**
   * This process's own package version (null: it cannot be read): the version
   * here when the synap updated is this one and its install does not say it.
   */
  ownVersion?: string | null;
  /**
   * Called once the plan is to install, before npm runs; false: nothing is
   * installed (exit 1, the hook said why). The `cli_update` job waits here for
   * the work running on this computer, so nothing newer answers at once.
   */
  beforeInstall?: (plan: { version: string; line: string }) => Promise<boolean>;
  /** `--channel`: install this channel's version (default: the newest, see {@link planUpdate}). */
  channel?: UpdateChannel;
  /** `--allow-downgrade`, with `channel`: that channel's version even when it is older. */
  allowDowngrade?: boolean;
  /** Called when nothing newer exists (nothing installed, nothing restarted), with the version here and the line said. */
  onCurrent?: (version: string | null, line: string) => Promise<void>;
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
  if (self && ofService && !sameInstall(self, ofService)) {
    warn(`This synap, ${installName(self)}, is another install than the one the waker's service runs; it is not updated. Keep the one the waker's service runs and remove this one: ${removeInstallCommand(self)}`);
  }
  // Never an older synap than the one updated (finding b26a6b7a): its version against npm's dist-tags.
  // The synap updated is this one: this process's own version when its install does not say it; another one's is never guessed.
  const targetIsSelf = !ofService || (self !== null && sameInstall(self, ofService));
  const current = target?.version ?? (targetIsSelf ? (d.ownVersion ?? null) : null) ?? (d.installedVersion ? await d.installedVersion(prefix) : null);
  let tags: DistTags;
  try {
    tags = await d.distTags(prefix);
  } catch (err) {
    warn(`Nothing was updated: which versions of synap npm has could not be read (${(err as Error).message}).`);
    return 1;
  }
  const plan = planUpdate({ current, tags, ...(d.channel ? { channel: d.channel } : {}), ...(d.allowDowngrade ? { allowDowngrade: true } : {}) });
  if (plan.action === "refuse") {
    warn(plan.line);
    return 1;
  }
  say(plan.line);
  if (plan.action === "current") {
    if (d.onCurrent) await d.onCurrent(current, plan.line);
    return 0;
  }
  if (d.beforeInstall && !(await d.beforeInstall({ version: plan.version, line: plan.line }))) return 1;
  const args = ["install", "-g", ...(prefix ? ["--prefix", prefix] : []), `${CLI_PACKAGE}@${plan.version}`];
  say(ofService ? `Updating the synap the waker's service runs, ${installName(ofService)}: npm ${args.join(" ")}` : `Installing it: npm ${args.join(" ")}`);
  const code = await d.npm(args);
  if (code !== 0) {
    warn(`npm ${args.join(" ")} failed (${code === null ? "it did not start" : `exit ${code}`}): nothing was restarted.`);
    return 1;
  }
  // What npm actually installed, read back; the version asked for when it cannot be read.
  const installed = (d.installedVersion ? await d.installedVersion(prefix) : null) ?? plan.version;
  say(`Installed synap ${installed}.`);
  if (compareVersions(installed, plan.version) !== 0) warn(`npm installed synap ${installed}, not ${plan.version} as asked.`);
  if (d.onInstalled) await d.onInstalled(installed);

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

/** npm's dist-tags of synap (`npm view @synap-core/cli dist-tags --json`, under `prefix`); throws with npm's words. */
function npmDistTags(prefix?: string | null): Promise<DistTags> {
  const args = ["view", CLI_PACKAGE, "dist-tags", "--json", ...(prefix ? ["--prefix", prefix] : [])];
  return new Promise((resolve, reject) =>
    execFile("npm", args, { timeout: 30_000, shell: process.platform === "win32" }, (err, stdout, stderr) => {
      // npm's first error line names the cause (its last one only points at a log file).
      if (err) return reject(new Error(String(stderr).trim().split("\n")[0] || err.message));
      try {
        const tags = JSON.parse(String(stdout)) as unknown;
        if (!tags || typeof tags !== "object" || Array.isArray(tags)) throw new Error("not an object");
        resolve(Object.fromEntries(Object.entries(tags).filter((e): e is [string, string] => typeof e[1] === "string")));
      } catch (e) {
        reject(new Error(`npm view answered no dist-tags (${(e as Error).message})`));
      }
    })
  );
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
    distTags: npmDistTags,
    // "unknown" (no package.json beside the build) is no version.
    ownVersion: ((v) => (compareVersions(v, v) === null ? null : v))(cliBuild().version),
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

export async function update(opts: { channel?: string; allowDowngrade?: boolean } = {}): Promise<void> {
  banner();
  log.heading("Update");
  const channel = opts.channel as UpdateChannel | undefined;
  if (channel !== undefined && !UPDATE_CHANNELS.includes(channel)) {
    log.warn(`Nothing was updated: --channel takes ${UPDATE_CHANNELS.join(" or ")}, not "${opts.channel}".`);
    process.exit(1);
  }
  if (opts.allowDowngrade && !channel) {
    log.warn("Nothing was updated: --allow-downgrade goes with --channel latest|next, the version to go back to.");
    process.exit(1);
  }
  const code = await runUpdate({ ...(await liveUpdateDeps()), ...(channel ? { channel } : {}), ...(opts.allowDowngrade ? { allowDowngrade: true } : {}) });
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
