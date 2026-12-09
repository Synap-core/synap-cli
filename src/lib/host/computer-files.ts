/**
 * The built-in `computer-files` capability (backend#1680,
 * `@synap-core/types/capability-manifest/computer-files.ts`): the pod makes
 * sure a tool's LOCATION folder exists on this computer before the tool keeps
 * its data there. It is not a catalog package and has no recipe in any
 * manifest: a `verb` job whose spec says `builtin: "computer-files"` is run
 * HERE, natively (no program, no shell), and its answer is ONE JSON object,
 * sent as a JSON answer is (`output.stdout`, `lease.ts`):
 *
 *   folder-check   what the folder is, changing nothing
 *   folder-ensure  create it (with its parents, mode 0700) when missing, then
 *                  the same answer (`created: true` when it made it)
 *
 *   { path, exists, writable, created?, freeBytes, totalBytes, error? }
 *
 * The job is tied to the installation it was leased on: `spec.capabilityKey`
 * is that installation's capability, and the folder is the one that
 * installation keeps its data in: the value of the folder setting a
 * `location` setting of its manifest names as its engine's
 * (`engine.setting`). Any other folder is refused (the job fails): the pod
 * queues this job on the ENGINE's installation of the storage computer, never
 * for an arbitrary path.
 *
 * The folder rules are checked again here, whatever the pod checked: the
 * contract's location rules for THIS system (`locationPathProblem`, after
 * `~` / `{home}` are expanded with this computer's home), and never a folder
 * on a disk that is not mounted (`unmountedVolume`: under /Volumes, /mnt,
 * /media or /run/media, a root on the same device as its parent is an
 * unplugged disk's leftover folder). An unplugged disk's folder is never
 * created on the startup disk instead. Not seen: a folder outside those roots
 * whose disk did not mount (a `/data` that is a plain folder of the startup
 * disk): nothing on the computer can tell it from a real one. A folder that cannot be used
 * is an answer with `error` (the sentence a person reads), never a folder
 * that is fine. Only a job the runner cannot read (an unknown recipe, no
 * path) fails.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { expandHome, locationPathProblem, readSettingsDeclaration } from "./tool-settings.js";
import { removeProbe, unmountedVolume } from "./tool-setup.js";
import {
  COMPUTER_FILES_RECIPES,
  FOLDER_STATE_ERROR_MAX,
  FOLDER_STATE_PATH_MAX,
  type ComputerFilesRecipe,
  type FolderState,
  type LeasedHostJob,
} from "./wire.js";

export interface ComputerFilesDeps {
  /** This computer's home folder (`~` / `{home}`). */
  home: string;
  /** `process.platform`: the location rules are this system's. */
  os: string;
  /** Free and total bytes of the disk holding an EXISTING path (default: statfs); null when it cannot say. */
  space?: (existingPath: string) => { freeBytes: number; totalBytes: number } | null;
  /** The device of a path (`stat().dev`), for the mount check (tests). */
  dev?: (p: string) => number | null;
}

/** A job the runner cannot read: it fails (never a folder answer). */
export class ComputerFilesRefusal extends Error {}

function statfsSpace(p: string): { freeBytes: number; totalBytes: number } | null {
  try {
    const s = fs.statfsSync(p);
    return { freeBytes: Math.floor(s.bavail * s.bsize), totalBytes: Math.floor(s.blocks * s.bsize) };
    // empty-ok: the computer cannot say; the answer carries null ("cannot say"), never a made-up number.
  } catch {
    return null;
  }
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

function isDir(p: string): boolean | null {
  try {
    return fs.statSync(p).isDirectory();
    // empty-ok: null is "nothing there" (a stat that fails), which every caller reads as not a folder.
  } catch {
    return null;
  }
}

/** The recipe a built-in job names, or a refusal. */
export function computerFilesRecipeOf(job: Pick<LeasedHostJob, "spec">): ComputerFilesRecipe {
  const r = job.spec?.recipe;
  if (!(COMPUTER_FILES_RECIPES as readonly unknown[]).includes(r)) {
    throw new ComputerFilesRefusal(`computer-files has no recipe ${JSON.stringify(r)} (only ${COMPUTER_FILES_RECIPES.join(", ")})`);
  }
  return r as ComputerFilesRecipe;
}

const bare = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/**
 * Why this folder is not one the leased installation keeps its data in, or
 * null. The installation's manifest names it: a `location` setting's
 * `engine.setting` is the folder setting its engine keeps the data in, and the
 * installation's value of that setting (else its default), expanded, must be
 * this folder. A job for another capability than the leased one is refused too.
 */
export function folderOwnershipProblem(
  job: Pick<LeasedHostJob, "spec" | "installation">,
  dir: string,
  home: string
): string | null {
  const inst = job.installation;
  if (job.spec?.capabilityKey !== inst.capabilityKey) {
    return `the job names ${JSON.stringify(job.spec?.capabilityKey)}, but it was leased on ${inst.capabilityKey}'s installation`;
  }
  let fields: Array<Record<string, unknown>> = [];
  try {
    fields = (readSettingsDeclaration(inst.manifest)?.fields ?? []) as unknown as Array<Record<string, unknown>>;
  } catch (err) {
    return (err as Error).message;
  }
  const settings = inst.settings ?? {};
  const engineKeys = fields
    .filter((f) => f.type === "location")
    .map((f) => (f.engine as { setting?: unknown } | undefined)?.setting)
    .filter((k): k is string => typeof k === "string");
  for (const key of engineKeys) {
    const decl = fields.find((f) => f.key === key);
    if (decl?.type !== "folder") continue;
    const value = Object.hasOwn(settings, key) ? settings[key] : decl.default;
    if (typeof value === "string" && value && bare(expandHome(value, home)) === bare(dir)) return null;
  }
  return engineKeys.length === 0
    ? `${inst.capabilityKey} declares no location whose engine keeps a folder here: refused`
    : `${dir} is not the folder ${inst.capabilityKey} keeps its data in here (its ${engineKeys.join(", ")} setting): refused`;
}

/**
 * What the runner needs to run a built-in job, read and checked before
 * anything runs: its recipe, its folder, and that the folder is the leased
 * installation's. Throws {@link ComputerFilesRefusal} otherwise.
 */
export function checkComputerFilesJob(
  job: Pick<LeasedHostJob, "spec" | "parameters" | "installation">,
  home: string
): { recipe: ComputerFilesRecipe; given: string; dir: string } {
  const recipe = computerFilesRecipeOf(job);
  const given = job.parameters?.path;
  if (typeof given !== "string" || given.length === 0) throw new ComputerFilesRefusal("computer-files: the job names no folder (parameters.path)");
  if (given.length > FOLDER_STATE_PATH_MAX) throw new ComputerFilesRefusal(`computer-files: the folder is over ${FOLDER_STATE_PATH_MAX} characters`);
  const dir = expandHome(given, home);
  const notOurs = folderOwnershipProblem(job, dir, home);
  if (notOurs) throw new ComputerFilesRefusal(`computer-files: ${notOurs}`);
  return { recipe, given, dir };
}

/**
 * Run one built-in recipe. Returns the folder's state (its `error` says why
 * it cannot be used) and a short line for the step's detail. Throws
 * {@link ComputerFilesRefusal} only on a job it cannot read.
 */
export function runComputerFiles(job: Pick<LeasedHostJob, "spec" | "parameters" | "installation">, deps: ComputerFilesDeps): { answer: FolderState; detail: string } {
  const { recipe, given, dir } = checkComputerFilesJob(job, deps.home);
  const space = deps.space ?? statfsSpace;
  const answer = (state: Omit<FolderState, "path">): { answer: FolderState; detail: string } => {
    const out: FolderState = { path: given, ...state, ...(state.error ? { error: clip(state.error, FOLDER_STATE_ERROR_MAX) } : {}) };
    const words = out.error
      ? out.error
      : [out.created ? "created" : "there", out.writable ? "writable" : "not writable", out.freeBytes !== null ? `${(out.freeBytes / 1e9).toFixed(1)} GB free` : "free space unknown"].join(", ");
    return { answer: out, detail: `${dir}: ${words}` };
  };
  const unusable = (error: string) => answer({ exists: isDir(dir) === true, writable: false, freeBytes: null, totalBytes: null, error });

  const problem = locationPathProblem(dir, deps.os);
  if (problem) return unusable(`${given} must be ${problem}: refused`);
  const vol = unmountedVolume(dir, deps.dev);
  if (vol) return unusable(`${dir} is on the disk ${vol}, which is not connected (not mounted): connect it, then try again`);

  let created = false;
  const there = isDir(dir);
  if (there === false) return unusable(`${dir} is a file, not a folder`);
  if (there === null) {
    if (recipe === "folder-check") {
      // Not there: where it WOULD go, and that disk's space (the nearest folder that exists).
      let parent = dir;
      while (isDir(parent) !== true && parent !== "/") parent = parent.replace(/\/[^/]*\/?$/, "") || "/";
      const s = space(parent);
      return answer({ exists: false, writable: false, freeBytes: s?.freeBytes ?? null, totalBytes: s?.totalBytes ?? null });
    }
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      created = true;
    } catch (err) {
      return unusable(`${dir} cannot be created: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
  }

  let writable: boolean;
  let error: string | undefined;
  let probeLeft: string | undefined;
  if (recipe === "folder-check") {
    // A check changes nothing: the permission bits say, no file is written.
    try {
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      writable = true;
    } catch {
      writable = false;
      error = `${dir} is not writable`;
    }
  } else {
    // Proven by writing: a randomly named file created exclusively (wx), then removed. It holds nothing.
    const probe = `${dir.replace(/\/+$/, "")}/.synap-write-check-${randomBytes(6).toString("hex")}`;
    try {
      fs.closeSync(fs.openSync(probe, "wx", 0o600));
      writable = true;
    } catch (err) {
      writable = false;
      error = `${dir} is not writable: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`;
    }
    // Written, so writable: a probe that cannot be removed is said in the step, never "not writable".
    if (writable && !removeProbe(probe)) probeLeft = probe;
  }
  const s = space(dir);
  const out = answer({
    exists: true,
    writable,
    ...(recipe === "folder-ensure" ? { created } : {}),
    freeBytes: s?.freeBytes ?? null,
    totalBytes: s?.totalBytes ?? null,
    ...(error ? { error } : {}),
  });
  return probeLeft ? { ...out, detail: `${out.detail} (its write check ${probeLeft} could not be removed)` } : out;
}
