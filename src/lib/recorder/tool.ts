/**
 * Synap Recorder as a capability (decision 8023c577, D4/D5): the pod installs
 * it on this Mac through the one install flow, and Synap's runner writes the
 * settings the person approved to `{tools}/screen-recorder/settings.json`
 * (`{"version", "values"}`, synap-cli#136). The app reads that file; this
 * module is the CLI's reading of it, for the sender and `synap record`.
 *
 * Two sources, never mixed for what is RECORDED and WHERE IT GOES:
 *
 * - the capability's file, when it exists: apps, window titles, storage
 *   folder, library, mode, buffer, keep-free, fps, max height. Changed only
 *   through the pod (`synap record config set`, the computer page);
 * - `~/.synap/recorder.json` (an install made before the capability) when it
 *   does not. Once the capability's file exists the legacy file is read ONLY
 *   for the sender's own knobs, which are not the recorder's: `podUrl`,
 *   `key`, `keepLocalDays`, `expireUnsentDays`, `promoteWorkspaceId`.
 *
 * Where the clips are: the capability's `storage` folder (recording/,
 * outbox/, buffer/, unfinished/, sent/ under it), else `~/.synap/recorder`.
 * The sender's own files (send.lock, sent.jsonl, the app's detailed
 * state.json and log) stay in `~/.synap/recorder` whatever the storage.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonStrict } from "../atomic-file.js";
import {
  defaultSettings,
  loadSettings,
  parseSettings,
  recorderPaths,
  type AppRule,
  type RecorderPaths,
  type RecorderSettings,
} from "./settings.js";

/** The catalog capability (`screen-recorder.capability.json`). */
export const RECORDER_CAPABILITY = "screen-recorder";
/** Its login item, written by Synap's runner (`live.synap.tool.<key>`). */
export const RECORDER_LOGIN_ITEM = `live.synap.tool.${RECORDER_CAPABILITY}`;

/** `{tools}/screen-recorder/`: `{tools}` is `~/.synap/tools/opt` (the runner's `localPlaceholders`). */
export function toolDir(home: string = os.homedir()): string {
  return path.join(home, ".synap", "tools", "opt", RECORDER_CAPABILITY);
}
export const toolSettingsFile = (home: string = os.homedir()) => path.join(toolDir(home), "settings.json");
export const toolStateFile = (home: string = os.homedir()) => path.join(toolDir(home), "state.json");

/** The values the capability declares (catalog `settings.fields`). */
export interface ToolValues {
  apps?: string[];
  windowTitles?: Array<{ app: string; title: string }>;
  storage?: string;
  library?: string | null;
  mode?: "all" | "buffer";
  bufferMinutes?: number;
  keepFreeGB?: number;
  fps?: number;
  maxHeight?: number;
}

/** The settings keys the pod owns: `config set` sends these to the pod, never to a local file. */
export const TOOL_SETTING_KEYS = [
  "apps",
  "windowTitles",
  "storage",
  "library",
  "mode",
  "bufferMinutes",
  "keepFreeGB",
  "fps",
  "maxHeight",
] as const;

/** The legacy keys that stay the sender's own (local, never the pod's). */
export const SENDER_KEYS = ["podUrl", "key", "keepLocalDays", "expireUnsentDays", "promoteWorkspaceId"] as const;

/** `~/x` and `{home}/x` → `<home>/x`, as the runner's `expandHome`. */
export function expandHome(p: string, home: string): string {
  if (p === "~" || p === "{home}") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  if (p.startsWith("{home}/")) return path.join(home, p.slice("{home}/".length));
  return p;
}

/**
 * The runner's file: `null` when there is none. A file that is not
 * `{version, values}` THROWS: the sender then sends nothing, as the app
 * records nothing (fail closed, never the legacy file instead).
 */
export function readToolSettings(file: string = toolSettingsFile()): { version: number; values: ToolValues } | null {
  if (!fs.existsSync(file)) return null;
  const raw = readJsonStrict(file) as { version?: unknown; values?: unknown } | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file} is not a JSON object`);
  if (!Number.isInteger(raw.version) || (raw.version as number) < 1) throw new Error(`${file} has no version`);
  if (!raw.values || typeof raw.values !== "object" || Array.isArray(raw.values)) throw new Error(`${file} has no values`);
  return { version: raw.version as number, values: raw.values as ToolValues };
}

/** The app's rule list from `apps` + `windowTitles`, the same mapping as the app (`RecorderSettings.parseTool`). */
export function rulesFromTool(values: ToolValues): AppRule[] {
  const titles = values.windowTitles ?? [];
  const rules: AppRule[] = [];
  for (const id of values.apps ?? []) {
    if (!id) continue;
    const narrowed = titles.filter((t) => t.app === id);
    if (narrowed.length === 0) rules.push({ bundleId: id });
    // An app with window titles records ONLY its windows so titled.
    else for (const t of narrowed) rules.push({ bundleId: id, windowTitle: t.title });
  }
  return rules;
}

/** What the recorder does and where its clips are, from whichever source is live. */
export interface RecorderConfig {
  source: "tool" | "legacy";
  settings: RecorderSettings;
  paths: RecorderPaths;
  /** The capability's values as the runner wrote them (tool source only). */
  values?: ToolValues;
  /** The capability's storage folder, expanded (tool source only). */
  storage?: string;
}

/**
 * The recorder's configuration. Tool source: the capability's values over
 * the legacy file's sender knobs (or the defaults), the destination the
 * capability's `library` (its host and path are read from the pod when the
 * sender runs: `resolveLibraryLocation`), the pod the CLI's active one when
 * the legacy file names none.
 */
export function loadRecorderConfig(opts: { home?: string; activePodUrl?: () => string | undefined } = {}): RecorderConfig {
  const home = opts.home ?? os.homedir();
  const legacyPaths = recorderPaths(home);
  const tool = readToolSettings(toolSettingsFile(home));
  if (!tool) return { source: "legacy", settings: loadSettings(legacyPaths), paths: legacyPaths };
  const legacy = fs.existsSync(legacyPaths.settings) ? loadSettings(legacyPaths) : defaultSettings();
  const v = tool.values;
  if (typeof v.storage !== "string" || !v.storage) throw new Error(`${toolSettingsFile(home)}: no storage folder is set`);
  const storage = expandHome(v.storage, home);
  if (!path.isAbsolute(storage) || storage.split(path.sep).includes("..")) {
    throw new Error(`${toolSettingsFile(home)}: the storage folder must be a full path (${v.storage})`);
  }
  const library = typeof v.library === "string" ? v.library.trim().toLowerCase() : "";
  const settings = parseSettings(
    {
      ...legacy,
      podUrl: legacy.podUrl || opts.activePodUrl?.() || "",
      mode: v.mode ?? "all",
      bufferMinutes: v.bufferMinutes ?? legacy.bufferMinutes,
      apps: rulesFromTool(v),
      video: { ...legacy.video, ...(v.fps !== undefined ? { fps: v.fps } : {}), ...(v.maxHeight !== undefined ? { maxHeight: v.maxHeight } : {}) },
      limits: { ...legacy.limits, ...(v.keepFreeGB !== undefined ? { minFreeGB: v.keepFreeGB } : {}) },
      // Host and path: the library's location, read from the pod when sending.
      destination: { kind: "library", libraryId: library, sshHost: "", path: "" },
    },
    toolSettingsFile(home)
  );
  return { source: "tool", settings, paths: clipPaths(legacyPaths, storage), values: v, storage };
}

/** The clip folders under the storage folder; the sender's own files stay where they were. */
export function clipPaths(base: RecorderPaths, storage: string): RecorderPaths {
  return {
    ...base,
    recording: path.join(storage, "recording"),
    outbox: path.join(storage, "outbox"),
    buffer: path.join(storage, "buffer"),
    sent: path.join(storage, "sent"),
    unfinished: path.join(storage, "unfinished"),
  };
}

/** `devbox:/data/screen-library` → host and path (the pod's `computerLocation` rule). */
export function parseLocation(location: string | null | undefined): { host: string; path: string } | null {
  const m = /^([^:/\s][^:]*):(\/.*)$/.exec((location ?? "").trim());
  return m ? { host: m[1]!.trim(), path: m[2]! } : null;
}

/** The `library` facet's `location` in a `synap_get_entity` answer, or why there is none. */
export function libraryLocationOf(entity: unknown): { location: string } | { problem: string } {
  const facets = (entity as { facets?: unknown })?.facets;
  if (!Array.isArray(facets)) return { problem: "the pod's answer carries no facets" };
  for (const f of facets as Array<Record<string, unknown>>) {
    const profile = f.profile as { slug?: unknown } | undefined;
    const facet = f.facet as { properties?: Record<string, unknown> } | undefined;
    if (profile?.slug !== "library") continue;
    const props = facet?.properties ?? {};
    if (props.storage !== "computer") return { problem: `it is not kept on a computer (storage ${String(props.storage ?? "pod")})` };
    if (typeof props.location !== "string" || !props.location) return { problem: "it names no location" };
    return { location: props.location };
  }
  return { problem: "it is not a library (no library role)" };
}
