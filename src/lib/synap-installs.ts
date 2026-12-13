/**
 * Which `synap` installs this computer has, so the waker's service runs the
 * same synap the person runs (dogfood 13 Dec 2026: `command -v synap` was an
 * nvm install of 1.13.1 while the waker's service ran Homebrew's 1.13.2, and
 * an old worker service ran the nvm one beside it).
 *
 * An install is one npm global prefix (`<prefix>/lib/node_modules/@synap-core/cli`,
 * its `<prefix>/bin/synap` a link into it): two paths to one file are one
 * install. A synap that is not under such a prefix (from source, a copy) is
 * named by its real file.
 */

import fs from "node:fs";
import path from "node:path";
import { findOnPath } from "./find-on-path.js";

export interface SynapInstall {
  /** As found: a `synap` on PATH, or the entry a service runs. */
  path: string;
  /** Its real file, links followed. */
  entry: string;
  /** The npm prefix it is installed under, or null when it is not an npm global install. */
  prefix: string | null;
  /** Its package's version, when it can be read. */
  version: string | null;
}

/** The package this CLI is published as. */
export const CLI_PACKAGE = "@synap-core/cli";

const GLOBAL_ENTRY = /^(.*)[/\\]lib[/\\]node_modules[/\\]@synap-core[/\\]cli(?:[/\\]|$)/;
/** Package managers that lay a package out the same way but own it themselves: never removed with `npm --prefix`. */
const NOT_NPM = /[/\\](?:\.volta|pnpm|\.pnpm|\.yarn|\.bun)[/\\]/;

/** The npm prefix of a real synap entry (`<prefix>/lib/node_modules/@synap-core/cli/…`) installed by npm, else null. */
export function installPrefix(entry: string): string | null {
  if (NOT_NPM.test(entry)) return null;
  return GLOBAL_ENTRY.exec(entry)?.[1] ?? null;
}

export interface InstallIo {
  realpath: (p: string) => string;
  readFile: (p: string) => string;
}

export const liveInstallIo: InstallIo = {
  realpath: (p) => fs.realpathSync(p),
  readFile: (p) => fs.readFileSync(p, "utf8"),
};

/** One synap, as an install; null when the path is not there. */
export function describeInstall(p: string, io: InstallIo = liveInstallIo): SynapInstall | null {
  let entry: string;
  try {
    entry = io.realpath(p);
    // empty-ok: a path that is not there is no install (the caller says so: a service whose entry is gone)
  } catch {
    return null;
  }
  const prefix = installPrefix(entry);
  let version: string | null = null;
  if (prefix) {
    try {
      const v = (JSON.parse(io.readFile(path.join(prefix, "lib", "node_modules", "@synap-core", "cli", "package.json"))) as { version?: unknown }).version;
      if (typeof v === "string") version = v;
      // empty-ok: an unreadable package.json leaves the version unknown (null, shown as no version), never a guess
    } catch {
      // Unreadable: the version is unknown, not an error.
    }
  }
  return { path: p, entry, prefix, version };
}

/** Two synaps are one install when they share a prefix (or, outside one, a real file). */
export function sameInstall(a: SynapInstall, b: SynapInstall): boolean {
  return a.prefix !== null || b.prefix !== null ? a.prefix === b.prefix : a.entry === b.entry;
}

/** No folder is excluded from a PATH lookup here. */
const NO_EXCLUDE = "/nonexistent";

/** A PATH's absolute folders only: a relative entry names a different folder in every working directory. */
function absoluteDirs(searchPath: string | undefined): string[] {
  return (searchPath ?? "").split(path.delimiter).filter((d) => d && path.isAbsolute(d));
}

/** `command -v synap`: the first executable `synap` in this PATH's absolute folders (`findOnPath`), as an install; null when none. */
export function synapOnPath(searchPath: string | undefined, io: InstallIo = liveInstallIo): SynapInstall | null {
  const f = findOnPath("synap", absoluteDirs(searchPath).join(path.delimiter), NO_EXCLUDE);
  return f ? describeInstall(f, io) : null;
}

/** Every synap install: each `synap` on PATH in PATH order, then `also` (a service's entry), one per install. */
export function findSynapInstalls(searchPath: string | undefined, also: string[] = [], io: InstallIo = liveInstallIo): SynapInstall[] {
  const out: SynapInstall[] = [];
  const add = (i: SynapInstall | null) => {
    if (i && !out.some((o) => sameInstall(o, i))) out.push(i);
  };
  for (const d of absoluteDirs(searchPath)) {
    const f = findOnPath("synap", d, NO_EXCLUDE);
    if (f) add(describeInstall(f, io));
  }
  for (const p of also) add(describeInstall(p, io));
  return out;
}

const shq = (s: string) => (/^[\w./:=@,+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * How to remove this install, to follow "remove …:": the one npm command for
 * an npm global install; for anything else (pnpm, volta, a dev checkout, a
 * copy) the way it was installed, never a guessed `rm` or `npm --prefix`.
 */
export function removeInstallCommand(i: SynapInstall): string {
  return i.prefix ? `npm uninstall -g --prefix ${shq(i.prefix)} ${CLI_PACKAGE}` : `the way it was installed (${i.path} is not an npm global install)`;
}

/** `/opt/homebrew/bin/synap (1.13.2)` */
export function installName(i: SynapInstall): string {
  return `${i.path}${i.version ? ` (${i.version})` : ""}`;
}

/**
 * What to say when a service is set up to run `service`: nothing when this
 * computer has one install; otherwise which one the service runs, which one
 * the terminal runs when that is another, and the one command per other
 * install that removes it.
 */
export function installsNotice(service: SynapInstall | null, installs: SynapInstall[], terminal: SynapInstall | null): string | null {
  if (!service) return null;
  const others = installs.filter((i) => !sameInstall(i, service));
  if (!others.length) return null;
  const lines = [`This computer has ${others.length + 1} synap installs. The waker's service runs ${installName(service)}, the one you ran.`];
  if (terminal && !sameInstall(terminal, service)) lines.push(`\`synap\` in your terminal runs another one: ${installName(terminal)}.`);
  lines.push(`Keep the one the waker's service runs; remove the other${others.length === 1 ? "" : "s"}:`, ...others.map((o) => `  ${removeInstallCommand(o)}`));
  return lines.join("\n");
}
