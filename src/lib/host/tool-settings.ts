/**
 * A tool installation's SETTINGS and LOGIN ITEM, as the computer fills them
 * (founder decision 8023c577; the contract is backend#1592,
 * `@synap-core/types/capability-manifest/{settings,computer}.ts`).
 *
 * The rule's single definition is the types package: `settingArgument` (THE
 * fill of a `{setting:<key>}`), `fillComputerText` (a login item arg or a
 * `permissions.filesystem` path, filled in ONE pass), `expandHome` and
 * `loginItemName`. The published types do not carry them yet, so this file
 * is a port of them as they stand there (plain TypeScript, the shapes the
 * runner reads), and test/host-tool-settings-parity.test.ts runs the same
 * fixtures through both whenever the backend source is checked out beside
 * this repo. Never fill a setting another way: a value that holds a control
 * character or starts with `-` is refused HERE, whatever the pod checked.
 *
 * The pod checked the declaration and the values when the person approved
 * them (`settingsDeclarationSchema`, `resolveSettingsFor`); the runner reads
 * only the shape it relies on, and refuses a block it cannot read.
 */

/** A control character (U+0000-U+001F, U+007F): never in a filled value. Mirrors `SETTING_CONTROL_CHARS`. */
// eslint-disable-next-line no-control-regex
export const SETTING_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** The types a `{setting:<key>}` can name. Mirrors `SCALAR_SETTING_TYPES`. */
export const SCALAR_SETTING_TYPES = ["text", "number", "boolean", "choice", "folder", "size", "duration", "app"] as const;

/** The computer's own placeholders. Mirrors `COMPUTER_PLACEHOLDERS`. */
export const COMPUTER_PLACEHOLDERS = ["home", "brewPrefix", "tools", "models", "workdir", "fixture"] as const;
export type ComputerPlaceholder = (typeof COMPUTER_PLACEHOLDERS)[number];

/** A login item's name: reverse-DNS, lowercase. Mirrors `LOGIN_ITEM_NAME`. */
export const LOGIN_ITEM_NAME = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/;
/** Every login item Synap writes is `live.synap.tool.<capabilityKey>`. Mirrors `LOGIN_ITEM_PREFIX`. */
export const LOGIN_ITEM_PREFIX = "live.synap.tool.";
/** Mirrors `LOGIN_ITEM_RESTARTS`. */
export const LOGIN_ITEM_RESTARTS = ["never", "on-failure", "always"] as const;
export type LoginItemRestart = (typeof LOGIN_ITEM_RESTARTS)[number];
/** `{workdir}` and `{fixture}` live as long as one job; a login item outlives it. Mirrors `LOGIN_ITEM_REFUSED_PLACEHOLDERS`. */
export const LOGIN_ITEM_REFUSED_PLACEHOLDERS = ["workdir", "fixture"] as const;
/** The systems a login item can be declared for. Mirrors `LOGIN_ITEM_OSES`. */
export const LOGIN_ITEM_OSES = ["darwin", "linux"] as const;

const PLACEHOLDER = /\{([^{}]*)\}/g;

/** One declared setting, as the runner reads it (the pod checked the rest). */
export interface SettingDecl {
  key: string;
  type: string;
  label?: string;
  required?: boolean;
  default?: unknown;
}

/** `manifest.settings` of the approved snapshot. */
export interface SettingsDeclaration {
  version?: number;
  fields: SettingDecl[];
}

/** What filling a `{setting:<key>}` needs on the computer. Mirrors `SettingFillContext`. */
export interface SettingFillContext {
  declaration: SettingsDeclaration | null;
  values: Record<string, unknown>;
  home?: string;
}

/** What filling a computer path or argv needs. Mirrors `ComputerFillContext`. */
export interface ComputerFillContext {
  placeholders: Partial<Record<ComputerPlaceholder, string>>;
  settings?: Omit<SettingFillContext, "home"> & { home?: string };
}

/** A setting's value as text, before it fills a placeholder (no expansion). Mirrors `settingText`. */
export function settingText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** `~`, `~/…`, `{home}` and `{home}/…` with the computer's home folder. Mirrors `expandHome`. */
export function expandHome(p: string, home: string): string {
  const base = home.replace(/\/+$/, "") || "/";
  const m = /^(~|\{home\})(\/.*)?$/.exec(p);
  if (!m) return p;
  return m[2] ? `${base === "/" ? "" : base}${m[2]}` : base;
}

/**
 * THE text a `{setting:<key>}` fills: its value (else its default) as text; a
 * folder with `~` / `{home}` expanded. Throws, naming the key, when it is not
 * a declared scalar, has no value, holds a control character, or starts with
 * `-`. Mirrors `settingArgument`.
 */
export function settingArgument(key: string, ctx: SettingFillContext): string {
  const f = ctx.declaration?.fields.find((x) => x.key === key);
  if (!f) throw new Error(`the setting ${key} is not declared`);
  if (!(SCALAR_SETTING_TYPES as readonly string[]).includes(f.type)) throw new Error(`the setting ${key} is a ${f.type}: it fills no placeholder`);
  const own = Object.hasOwn(ctx.values, key) ? ctx.values[key] : undefined;
  const value = own ?? f.default;
  if (value === undefined || value === null || typeof value === "object") throw new Error(`the installation has no value for the setting ${key}`);
  let text = settingText(value);
  if (f.type === "folder") {
    if (/^(~|\{home\})(\/|$)/.test(text)) {
      if (!ctx.home) throw new Error(`the setting ${key} is in the home folder (${text}): the runner gives its home to expand it`);
      text = expandHome(text, ctx.home);
    }
  }
  if (SETTING_CONTROL_CHARS.test(text)) throw new Error(`the setting ${key} holds a control character`);
  if (text.startsWith("-")) throw new Error(`the setting ${key} (${JSON.stringify(text)}) starts with "-": it would read as an option`);
  return text;
}

/**
 * THE fill of a login item arg or a `permissions.filesystem` path: every
 * `{name}` and `{setting:<key>}` replaced in ONE pass, so a filled value is
 * never read as a placeholder. Throws on one it cannot fill. Mirrors
 * `fillComputerText`.
 */
export function fillComputerText(text: string, ctx: ComputerFillContext): string {
  return text.replace(PLACEHOLDER, (_m, ref: string) => {
    if (ref.startsWith("setting:")) {
      if (!ctx.settings) throw new Error(`${text}: no settings to fill {${ref}}`);
      return settingArgument(ref.slice("setting:".length), { ...ctx.settings, home: ctx.settings.home ?? ctx.placeholders.home });
    }
    const value = (ctx.placeholders as Record<string, string | undefined>)[ref];
    if (value === undefined) throw new Error(`${text}: the computer has no value for {${ref}}`);
    return value;
  });
}

/** A folder value's longest. Mirrors `SETTING_FOLDER_MAX`. */
export const SETTING_FOLDER_MAX = 1024;
/** Folders too broad for a tool's read-write grant. Mirrors `TOO_BROAD_FOLDERS`. */
export const TOO_BROAD_FOLDERS = ["/", "~", "{home}", "/Users", "/home"] as const;
const FOLDER_PATH = /^(\/|~(\/|$)|\{home\}(\/|$)|[A-Za-z]:\\)/;

/**
 * Why a folder value is not one the contract allows, or null. Mirrors
 * `folderPathProblem`: the pod checked it when the person approved it; the
 * runner checks it again before it creates or grants anything there.
 */
export function folderPathProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return "a folder path";
  if (value.length > SETTING_FOLDER_MAX) return `a folder path of at most ${SETTING_FOLDER_MAX} characters`;
  if (SETTING_CONTROL_CHARS.test(value)) return "a folder path with no control characters";
  if (!FOLDER_PATH.test(value)) return "an absolute folder path (/…, ~/… or {home}/…)";
  if (value.split(/[\\/]/).includes("..")) return "a folder path with no .. segment";
  const bare = value.length > 1 ? value.replace(/[\\/]+$/, "") : value;
  if ((TOO_BROAD_FOLDERS as readonly string[]).includes(bare || "/") || /^[A-Za-z]:\\?$/.test(bare))
    return "a folder inside your home or a disk, not the whole of it (the tool may read and write there)";
  return null;
}

/** The systems a location's folder is checked for. Mirrors the contract's POSIX systems. */
const POSIX_SYSTEMS = new Set(["darwin", "linux"]);

/**
 * Folders a tool never keeps its data in, per system of the STORAGE computer
 * (equal to one, or inside one; macOS without case). Mirrors
 * `LOCATION_SYSTEM_FOLDERS` (backend#1680).
 */
export const LOCATION_SYSTEM_FOLDERS: Record<"darwin" | "linux", readonly string[]> = {
  darwin: ["/System", "/Library", "/private", "/usr", "/bin", "/sbin", "/etc", "/var", "/tmp", "/dev", "/cores", "/Applications"],
  linux: ["/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/proc", "/sys", "/dev", "/boot", "/root", "/run", "/tmp", "/var/lib", "/var/run"],
};

/**
 * Why `path` is not a location's folder on a computer running `os`, or null.
 * Mirrors `locationPathProblem` (backend#1680): the folder rules of
 * {@link folderPathProblem}, plus, for THAT system: absolute (`/…`, never `~`
 * or `{home}`: the runner expands those first), no `.` segment, never a
 * whole home or disk, never inside the system's own trees. The pod checked
 * it at the ask and the approval; the runner checks it again before it
 * creates anything there (`computer-files.ts`).
 */
export function locationPathProblem(path: unknown, os: string | null | undefined): string | null {
  const bad = folderPathProblem(path);
  if (bad) return bad;
  if (!os || !POSIX_SYSTEMS.has(os))
    return os
      ? `a folder on macOS or Linux (this computer runs ${os}, which cannot hold a location yet)`
      : "a folder on a computer whose system is known (it has not reported it yet: run its runner once)";
  const raw = path as string;
  if (!raw.startsWith("/")) return "an absolute folder path on that computer (/…), not ~ or {home}";
  const segments = raw.split("/").filter((s) => s !== "");
  if (segments.includes(".")) return "a folder path with no . segment";
  const fold = os === "darwin";
  const norm = (p: string) => (fold ? p.toLowerCase() : p);
  const bare = norm(`/${segments.join("/")}`);
  const parts = norm(segments.join("/")).split("/");
  const tooBroad =
    bare === "/" ||
    (parts.length <= 2 && (parts[0] === (fold ? "users" : "home") || (fold && parts[0] === "volumes") || (!fold && parts[0] === "mnt"))) ||
    (!fold && parts[0] === "media" && parts.length <= 3) ||
    bare === "/root";
  if (tooBroad) return "a folder inside a home or a disk, not the whole of it (the tool may read and write there)";
  const system = LOCATION_SYSTEM_FOLDERS[os as "darwin" | "linux"].find((root) => {
    const r = norm(root);
    return bare === r || bare.startsWith(`${r}/`);
  });
  if (system) return `a folder outside the system's own folders (${system} belongs to ${os === "darwin" ? "macOS" : "Linux"})`;
  return null;
}

/**
 * Is this a capability key the computer keeps files and a login item for?
 * ONE rule for both (`{tools}/<key>/`, `live.synap.tool.<key>`): the key
 * makes a valid login item name.
 */
export function capabilityKeyOk(capabilityKey: string): boolean {
  return loginItemName(capabilityKey) !== null;
}

/** `live.synap.tool.<capabilityKey>`, or null when the key cannot make a valid label / unit name. Mirrors `loginItemName`. */
export function loginItemName(capabilityKey: string): string | null {
  const name = `${LOGIN_ITEM_PREFIX}${capabilityKey}`;
  return name.length <= 128 && LOGIN_ITEM_NAME.test(name) ? name : null;
}

/** The setting keys a string names (`{setting:<key>}`), in order. Mirrors `settingRefs`. */
export function settingRefs(text: string): string[] {
  return [...text.matchAll(/\{setting:([^{}]*)\}/g)].map((m) => m[1]!);
}

// ── Reading the approved snapshot ─────────────────────────────────────────────

/** A computer block the runner cannot read: the job fails loudly, never reads it as "none". */
export class ToolBlockError extends Error {
  constructor(block: string, why: string) {
    super(`the approved manifest's ${block} block cannot be read (${why}): nothing was changed`);
    this.name = "ToolBlockError";
  }
}

/** The computer blocks: flat (an installation's snapshot) or a catalog manifest's `spec`. */
export function computerBlocks(manifest: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const m = manifest ?? {};
  return (m.spec && typeof m.spec === "object" ? m.spec : m) as Record<string, unknown>;
}

/** The settings declaration, or null when there is none. Throws {@link ToolBlockError} on one it cannot read. */
export function readSettingsDeclaration(manifest: Record<string, unknown> | null | undefined): SettingsDeclaration | null {
  const raw = computerBlocks(manifest).settings;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || !Array.isArray((raw as { fields?: unknown }).fields)) throw new ToolBlockError("settings", "no list of fields");
  const fields = (raw as { fields: unknown[] }).fields;
  for (const f of fields) {
    if (!f || typeof f !== "object" || typeof (f as SettingDecl).key !== "string" || typeof (f as SettingDecl).type !== "string") {
      throw new ToolBlockError("settings", "a field without a key or a type");
    }
  }
  return raw as SettingsDeclaration;
}

/** The declaration's version as the computer writes it: `settingsVersion` from the lease, else the manifest's (1 when unstated). Mirrors `rawSettingsVersion`. */
export function rawSettingsVersion(manifest: Record<string, unknown> | null | undefined): number | null {
  const raw = computerBlocks(manifest).settings;
  if (!raw || typeof raw !== "object") return null;
  const v = (raw as { version?: unknown }).version;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : 1;
}

/** One OS's login item, as the runner reads it. */
export interface OsLoginItem {
  program: string;
  args?: string[];
  restart?: LoginItemRestart;
}

/** The login item declared for this OS, or null. Throws {@link ToolBlockError} on one it cannot read (a declared `name` included). */
export function readLoginItem(manifest: Record<string, unknown> | null | undefined, os: string): OsLoginItem | null {
  const raw = computerBlocks(manifest).loginItem;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") throw new ToolBlockError("loginItem", "not an object");
  const item = (raw as Record<string, unknown>)[os];
  if (item === undefined || item === null) return null;
  if (typeof item !== "object") throw new ToolBlockError("loginItem", `${os} is not an object`);
  const i = item as Record<string, unknown>;
  if ("name" in i) throw new ToolBlockError("loginItem", `a login item's name is not declared: it is ${LOGIN_ITEM_PREFIX}<capabilityKey>`);
  if (typeof i.program !== "string" || !/^[A-Za-z0-9._-]+$/.test(i.program)) throw new ToolBlockError("loginItem", "its program is not a bin name");
  if (i.args !== undefined && (!Array.isArray(i.args) || !i.args.every((a) => typeof a === "string"))) {
    throw new ToolBlockError("loginItem", "its args are not a list of strings");
  }
  if (i.restart !== undefined && !(LOGIN_ITEM_RESTARTS as readonly unknown[]).includes(i.restart)) {
    throw new ToolBlockError("loginItem", `restart is not one of ${LOGIN_ITEM_RESTARTS.join(", ")}`);
  }
  return { program: i.program, ...(i.args ? { args: i.args as string[] } : {}), ...(i.restart ? { restart: i.restart as LoginItemRestart } : {}) };
}

/** `permissions.filesystem`, as declared (`{path, access}` each). */
export function readFilesystemPermissions(manifest: Record<string, unknown> | null | undefined): Array<{ path: string; access: string }> {
  const perms = computerBlocks(manifest).permissions;
  const list = perms && typeof perms === "object" ? (perms as { filesystem?: unknown }).filesystem : undefined;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (e): e is { path: string; access: string } => !!e && typeof e === "object" && typeof (e as { path?: unknown }).path === "string"
  );
}
