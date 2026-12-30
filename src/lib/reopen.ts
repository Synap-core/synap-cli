/**
 * Reopen a conversation of the person's own in any AI program, by the recipe in
 * its agent template (`launch.program` + `reopen {idPattern, args}`), read from
 * the pod. Nothing here knows a program.
 *
 * It is not a wake: the program runs in the person's terminal with their own
 * sign-in, gets no key, and nothing records how it ends.
 *
 * The recipe comes from the pod and becomes a program run on this computer. So
 * it is shown whole before the first run, it runs only after the person's yes,
 * and a change asks again (`lib/command-pin.ts`), and so does a folder new for
 * that program: what a program finds in its folder can act too. The caller gives only the
 * program's type, the conversation's id and the folder, never a command.
 */

import fs from "node:fs";
import path from "node:path";
import { commandHash, compareCommandPin, writeCommandPin, type CommandPin } from "./command-pin.js";
import { findOnPath } from "./find-on-path.js";
import type { ServedAgentTemplate } from "./host/agent-add.js";

export type ReopenRefusal =
  | "not_connected"
  | "pod_unreadable"
  | "no_template"
  | "cannot_reopen"
  | "bad_recipe"
  | "bad_conversation"
  | "no_folder"
  | "not_installed"
  | "not_accepted"
  | "changed";

export class ReopenRefused extends Error {
  constructor(
    readonly refusal: ReopenRefusal,
    message: string
  ) {
    super(message);
    this.name = "ReopenRefused";
  }
}

export interface ReopenPlan {
  template: string;
  name: string;
  program: string;
  /** The program's absolute path, then its arguments: exactly what runs. */
  argv: string[];
  /** The same, as one line a person can read whole (`shownCommand`). */
  command: string;
  folder: string;
  fingerprint: string;
  /** The person already said yes to this recipe, and to this folder for it, on this computer. */
  accepted: boolean;
  /** The command they said yes to before, when this one is not it (null too when only the folder is new). */
  was: string | null;
}

const MAX_ID = 128;
/** Whatever the template's pattern allows: never an option ("-x"), a path, a blank or a shell's own character. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;
/** What a person can read before they say yes: a longer recipe is refused, not cut. */
const MAX_ARGS = 32;
const MAX_CHARS = 1000;
const BARE_PROGRAM = /^[^/\\\s\p{C}-][^/\\\s\p{C}]*$/u;
/** Characters a line does not show as they are: controls, invisible ones, line breaks, blanks other than a space. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

/** One line where every argument is seen: quoted when needed, a run of blanks said as its length. */
export function shownCommand(argv: readonly string[]): string {
  return argv
    .map((a) => (/^[\w@%+=:,./{}~-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''").replace(/ {2,}/g, (m) => `<${m.length} spaces>`)}'`))
    .join(" ");
}

interface Recipe {
  program: string;
  args: string[];
  idPattern: string;
}

/** The template's recipe, checked: what the pod serves is not trusted to be one. */
function readRecipe(t: ServedAgentTemplate): Recipe {
  const program = t.launch?.program;
  const r = t.reopen as { idPattern?: unknown; args?: unknown } | null | undefined;
  if (!program || !r) throw new ReopenRefused("cannot_reopen", `Your pod does not say how ${t.name} reopens a conversation.`);
  const bad = (why: string) => new ReopenRefused("bad_recipe", `The way your pod says ${t.name} reopens a conversation is refused: ${why}.`);
  if (typeof program !== "string" || !BARE_PROGRAM.test(program)) throw bad("it names a program by something else than its name");
  if (!Array.isArray(r.args) || !r.args.every((a): a is string => typeof a === "string") || typeof r.idPattern !== "string" || !r.idPattern) {
    throw bad("it is not complete");
  }
  if (r.args.length > MAX_ARGS || r.args.join(" ").length > MAX_CHARS) throw bad("it is too long to read before you say yes");
  if ([...r.args, r.idPattern].some((a) => UNSEEN.test(a))) throw bad("it holds characters that cannot be seen");
  const names = r.args.flatMap((a) => [...a.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]));
  if (names.some((n) => n !== "id")) throw bad("it asks for something else than the conversation");
  if (!names.length) throw bad("it does not say which conversation");
  return { program, args: r.args, idPattern: r.idPattern };
}

/** The id must be plain, and one whole match of the template's pattern. */
function checkConversation(id: string, pattern: string, name: string): void {
  const no = new ReopenRefused("bad_conversation", `This is not a conversation id of ${name}.`);
  // Bounded before the pattern runs: it comes from the pod.
  if (id.length > MAX_ID || !PLAIN_ID.test(id)) throw no;
  let whole: RegExp;
  try {
    // Compiled alone first: "a)|(?:b" is a pattern only once wrapped, and would then escape the wrapping.
    new RegExp(pattern);
    whole = new RegExp(`^(?:${pattern})$`);
  } catch {
    throw new ReopenRefused("bad_recipe", `The way your pod says ${name} reopens a conversation is refused: its rule for ids cannot be read.`);
  }
  if (!whole.test(id)) throw no;
}

/** What the person said yes to: the recipe, and the folders (where they really are) it may open in. */
export interface ReopenRecord extends CommandPin {
  folders: string[];
}

/** One record per template: a conversation of the person's own belongs to no agent. */
export const reopenPinPath = (home: string, template: string): string => path.join(home, ".synap", "reopen", `${encodeURIComponent(template)}.json`);

/** The record, or null when there is none. An unreadable one is null too: it is a yes nobody can read, so it asks. */
function readPin(file: string): ReopenRecord | null {
  try {
    const pin = JSON.parse(fs.readFileSync(file, "utf8")) as ReopenRecord;
    return pin && typeof pin === "object" && Array.isArray(pin.args) && Array.isArray(pin.folders) ? pin : null;
    // empty-ok: no record, or one that cannot be read, is "not accepted": the person is asked
  } catch {
    return null;
  }
}

export interface ReopenInput {
  conversation: string;
  folder: string;
}

export interface ReopenContext {
  home: string;
  /** Where a program is looked up: this process's PATH. */
  searchPath: string | undefined;
}

/** What would run, and whether the person already said yes. Runs and records nothing. THROWS {@link ReopenRefused}. */
export function planReopen(t: ServedAgentTemplate, input: ReopenInput, c: ReopenContext): { plan: ReopenPlan; want: ReopenRecord; recorded: ReturnType<typeof compareCommandPin> | null } {
  const recipe = readRecipe(t);
  checkConversation(input.conversation, recipe.idPattern, t.name);
  const { folder } = input;
  if (!path.isAbsolute(folder) || UNSEEN.test(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new ReopenRefused("no_folder", "The folder it ran in is not on this computer.");
  }
  // Absolute folders only: a relative one names another place in every folder.
  const dirs = (c.searchPath ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d));
  const programPath = findOnPath(recipe.program, dirs.join(path.delimiter), "/nonexistent");
  if (!programPath) throw new ReopenRefused("not_installed", `${t.name} was not found on this computer (looked for ${recipe.program}).`);

  const pin = readPin(reopenPinPath(c.home, t.slug));
  const known = pin?.folders ?? [];
  const realFolder = fs.realpathSync(folder);
  const want: ReopenRecord = {
    kind: "reopen",
    template: t.slug,
    version: typeof t.version === "string" ? t.version : null,
    program: recipe.program,
    programPath,
    args: recipe.args,
    idPattern: recipe.idPattern,
    pinnedAt: new Date().toISOString(),
    folders: [...new Set([...known, realFolder])],
  };
  // No template update answers for the person: they are at the screen, so any change asks (a wake has its own rule).
  const recorded = pin && compareCommandPin(pin, want);
  const accepted = recorded !== null && recorded !== "changed" && known.includes(realFolder);
  const argv = [programPath, ...recipe.args.map((a) => a.replace(/\{id\}/g, () => input.conversation))];
  return {
    plan: {
      template: t.slug,
      name: t.name,
      program: recipe.program,
      argv,
      command: shownCommand(argv),
      folder,
      fingerprint: commandHash(want),
      accepted,
      was: pin && recorded === "changed" ? shownCommand([pin.programPath ?? pin.program, ...pin.args]) : null,
    },
    want,
    recorded,
  };
}

/** Record the person's yes (or the version it now comes from). */
export const recordReopen = (home: string, want: ReopenRecord): void => writeCommandPin(reopenPinPath(home, want.template), want);
