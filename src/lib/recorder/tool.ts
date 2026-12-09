/**
 * Synap Recorder as a capability (`screen-recorder`): the pod installs it on
 * this Mac through the one install flow, and Synap's runner writes the
 * settings the person approved to `{tools}/screen-recorder/settings.json`
 * (`{"version", "values"}`, synap-cli#136). The app reads that file; this
 * module is the CLI's reading of it, for the sender and `synap record`.
 *
 * Two sources, never mixed for what is RECORDED and WHERE IT GOES:
 *
 * - the capability's file, when it exists: apps, window titles, storage
 *   folder, library, mode, buffer, keep-free, fps, max height. Changed only
 *   through the pod (`synap record config set`, the computer page). Where the
 *   clips GO is the `storeOn` location (backend#1680): the runner writes it,
 *   as the pod resolved it, to `{tools}/screen-recorder/locations.json`
 *   (`readToolLocations`), with the id of the library kept there; an older
 *   manifest's `library` setting (a library id) is read when there is none;
 * - `~/.synap/recorder.json` (an install made before the capability) when it
 *   does not. Once the capability's file exists the legacy file is read ONLY
 *   for the sender's own knobs, which are not the recorder's: `podUrl`,
 *   `key`, `keepLocalDays`, `expireUnsentDays`, `promoteWorkspaceId`.
 *
 * Where the clips are: the capability's `storage` folder (recording/,
 * outbox/, buffer/, unfinished/, sent/ under it), else `~/.synap/recorder`.
 * It is only the BUFFER: each clip leaves it through the pod for the library
 * (`library.add` with a pod file, `outbox.ts`), and the recorder stops while
 * its disk has less than `keepFreeGB` free.
 * The sender's own files (send.lock, sent.jsonl, the app's detailed
 * state.json and log) stay in `~/.synap/recorder` whatever the storage.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonStrict } from "../atomic-file.js";
import { expandHome } from "../host/tool-settings.js";
import { locationsFileOf, settingsFileOf, stateFileOf, toolDataDir } from "../host/tool-setup.js";
import type { LeasedLocation } from "../host/wire.js";
import { localPlaceholders } from "../host/tool-run.js";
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

/** `{tools}/screen-recorder/`, the runner's own folder for this tool (`toolDataDir`), and its two files. */
export const toolDir = () => toolDataDir(localPlaceholders(), RECORDER_CAPABILITY);
export const toolSettingsFile = () => settingsFileOf(localPlaceholders(), RECORDER_CAPABILITY);
export const toolStateFile = () => stateFileOf(localPlaceholders(), RECORDER_CAPABILITY);
export const toolLocationsFile = () => locationsFileOf(localPlaceholders(), RECORDER_CAPABILITY);

/** The `location` setting the clips go to (`storeOn`: one of the person's computers and a folder on it). */
export const STORE_ON = "storeOn";

/**
 * One entry of `apps` from settings version 3: an app, and optionally the end
 * of the window titles it is narrowed to. A bare string (`"com.apple.mail"`)
 * is read as `{app}`.
 */
export interface AppEntry {
  app: string;
  titleEndsWith?: string;
}

/** The values the capability declares (catalog `settings.fields`). */
export interface ToolValues {
  /**
   * What is recorded. Up to settings version 2: app ids, narrowed by
   * `windowTitles`. From version 3 ({@link APPS_LIST_FROM_VERSION}): ONE list
   * of {@link AppEntry} (`windowTitles` is gone).
   */
  apps?: Array<string | AppEntry>;
  /** Settings version 1 and 2 only: narrows an app of `apps` to its windows so titled. */
  windowTitles?: Array<{ app: string; title: string }>;
  storage?: string;
  /** An older manifest's library id; a newer one names a location (`storeOn`). */
  library?: string | null;
  /** Where the clips go: `{computerId, path}` (its library is in locations.json). */
  storeOn?: { computerId: string; path: string } | null;
  mode?: "all" | "buffer";
  bufferMinutes?: number;
  /** Free space to keep on the storage folder's disk: GB in settings version 1, a size in BYTES from version 2 (`keepFreeGBOf`). */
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
  "storeOn",
  "mode",
  "bufferMinutes",
  "keepFreeGB",
  "fps",
  "maxHeight",
] as const;

/** The legacy keys that stay the sender's own (local, never the pod's). */
export const SENDER_KEYS = ["podUrl", "key", "keepLocalDays", "expireUnsentDays", "promoteWorkspaceId"] as const;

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

/**
 * The runner's locations file (`locations.json`): `null` when there is none
 * (no location named, or a runner older than backend#1680). A file that is
 * not an object of locations THROWS, like the settings file: the sender then
 * sends nothing.
 */
export function readToolLocations(file: string = toolLocationsFile()): Record<string, LeasedLocation> | null {
  if (!fs.existsSync(file)) return null;
  const raw = readJsonStrict(file) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file} is not a JSON object`);
  for (const [key, v] of Object.entries(raw)) {
    const loc = v as Record<string, unknown> | null;
    if (!loc || typeof loc !== "object" || typeof loc.computerId !== "string" || typeof loc.path !== "string") {
      throw new Error(`${file}: the location ${key} is not {computerId, path, ...}`);
    }
  }
  return raw as Record<string, LeasedLocation>;
}

/** The settings version from which `keepFreeGB` is a `size` in bytes (the manifest that declares it so says version 2). */
export const KEEP_FREE_BYTES_FROM_VERSION = 2;

/**
 * `keepFreeGB` in GB, by the version of the settings the runner wrote: the
 * first manifest's number of GB (version 1), a size in bytes from version 2
 * (decimal GB, as the pod's size units are). The app reads the same rule;
 * both suites read native/recorder/Tests/RecorderCoreTests/keep-free.cases.json.
 */
export function keepFreeGBOf(value: number, version: number): number {
  return version >= KEEP_FREE_BYTES_FROM_VERSION ? value / 1e9 : value;
}

/**
 * The library the clips go to: the one the pod keeps at the `storeOn`
 * location (locations.json), else an older manifest's `library` id. `null`
 * with a reason when there is none yet.
 */
export function libraryOf(values: ToolValues, locations: Record<string, LeasedLocation> | null): { libraryId: string } | { none: string } {
  const loc = locations?.[STORE_ON];
  if (loc) {
    if (loc.libraryId) return { libraryId: loc.libraryId.trim().toLowerCase() };
    return { none: `the pod has not prepared the library at ${loc.location ?? loc.path} yet (it does at the next install or check)` };
  }
  if (values.storeOn) return { none: "the location chosen for the clips is not on this computer yet (the next check of the recorder writes it)" };
  const legacy = typeof values.library === "string" ? values.library.trim().toLowerCase() : "";
  return legacy ? { libraryId: legacy } : { none: "no place is chosen for the clips (storeOn)" };
}

/** The settings version from which `apps` is ONE list of {@link AppEntry} and `windowTitles` is gone. */
export const APPS_LIST_FROM_VERSION = 3;

/**
 * The app's rule list from the runner's values, by the settings version it
 * wrote beside them: the same mapping as the app (`RecorderSettings.parseTool`);
 * both suites read the cases in native/recorder/Tests/RecorderCoreTests/app-rules.cases.json. Which rule records a
 * window (the default browser resolved first, a conflict recorded as nothing) is the app's (`resolveRule`).
 *
 * - Up to version 2: `apps` (ids) + `windowTitles` ({app, title}): an app with
 *   window titles records ONLY its windows so titled.
 * - From version 3: `apps` is a list of {app, titleEndsWith?} (a bare string
 *   is {app}). An app with an entry without `titleEndsWith` records every
 *   window, whatever else is listed for it; an app whose entries all carry
 *   one records only its windows whose title ends with one of them. The rules
 *   come in the order each app first appears.
 */
export function rulesFromTool(values: ToolValues, version = 1): AppRule[] {
  if (version >= APPS_LIST_FROM_VERSION) return rulesFromAppList(values.apps ?? []);
  const titles = values.windowTitles ?? [];
  const rules: AppRule[] = [];
  for (const id of (values.apps ?? []) as string[]) {
    if (!id) continue;
    const narrowed = titles.filter((t) => t.app === id);
    if (narrowed.length === 0) rules.push({ bundleId: id });
    // An app with window titles records ONLY its windows so titled.
    else for (const t of narrowed) rules.push({ bundleId: id, windowTitle: t.title });
  }
  return rules;
}

/** Version 3's `apps` as rules. An item that is neither an app id nor {app} THROWS (the sender then sends nothing, as the app records nothing). */
function rulesFromAppList(apps: Array<string | AppEntry>): AppRule[] {
  if (!Array.isArray(apps)) throw new Error("apps must be a list of {app, titleEndsWith}");
  /** Per app, in first-seen order: null = every window, else the title ends it is narrowed to. */
  const byApp = new Map<string, string[] | null>();
  for (const item of apps) {
    const entry = typeof item === "string" ? { app: item } : item;
    if (!entry || typeof entry !== "object" || typeof entry.app !== "string") throw new Error("each apps item needs an app");
    if (entry.titleEndsWith !== undefined && entry.titleEndsWith !== null && typeof entry.titleEndsWith !== "string") {
      throw new Error("titleEndsWith must be text");
    }
    if (!entry.app) continue;
    const title = entry.titleEndsWith || "";
    const seen = byApp.get(entry.app);
    if (!title) byApp.set(entry.app, null);
    else if (seen === undefined) byApp.set(entry.app, [title]);
    else if (seen !== null && !seen.includes(title)) seen.push(title);
  }
  const rules: AppRule[] = [];
  for (const [app, titles] of byApp) {
    if (titles === null) rules.push({ bundleId: app });
    else for (const t of titles) rules.push({ bundleId: app, windowTitle: t });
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
  /** The settings version the runner wrote beside them (tool source only). */
  version?: number;
  /** The capability's storage folder, expanded (tool source only). */
  storage?: string;
  /** Why there is no library to send to yet (tool source only). */
  noLibrary?: string;
}

/**
 * The recorder's configuration. Tool source: the capability's values over
 * the legacy file's sender knobs (or the defaults), the destination the
 * capability's `library` (its host and path are read from the pod when the
 * sender runs: `resolveLibraryLocation`), the pod the CLI's active one when
 * the legacy file names none.
 */
export function loadRecorderConfig(opts: { activePodUrl?: () => string | undefined } = {}): RecorderConfig {
  const home = os.homedir();
  const legacyPaths = recorderPaths(home);
  const tool = readToolSettings(toolSettingsFile());
  if (!tool) return { source: "legacy", settings: loadSettings(legacyPaths), paths: legacyPaths };
  const legacy = fs.existsSync(legacyPaths.settings) ? loadSettings(legacyPaths) : defaultSettings();
  const v = tool.values;
  if (typeof v.storage !== "string" || !v.storage) throw new Error(`${toolSettingsFile()}: no storage folder is set`);
  const storage = expandHome(v.storage, home);
  if (!path.isAbsolute(storage) || storage.split(path.sep).includes("..")) {
    throw new Error(`${toolSettingsFile()}: the storage folder must be a full path (${v.storage})`);
  }
  const lib = libraryOf(v, readToolLocations(toolLocationsFile()));
  const library = "libraryId" in lib ? lib.libraryId : "";
  const settings = parseSettings(
    {
      ...legacy,
      podUrl: legacy.podUrl || opts.activePodUrl?.() || "",
      mode: v.mode ?? "all",
      bufferMinutes: v.bufferMinutes ?? legacy.bufferMinutes,
      apps: rulesFromTool(v, tool.version),
      video: { ...legacy.video, ...(v.fps !== undefined ? { fps: v.fps } : {}), ...(v.maxHeight !== undefined ? { maxHeight: v.maxHeight } : {}) },
      limits: { ...legacy.limits, ...(typeof v.keepFreeGB === "number" ? { minFreeGB: keepFreeGBOf(v.keepFreeGB, tool.version) } : {}) },
      // The clips travel through the pod (library.add with a pod file): no host, no path.
      destination: { kind: "library", libraryId: library, sshHost: "", path: "" },
    },
    toolSettingsFile()
  );
  return { source: "tool", settings, paths: clipPaths(legacyPaths, storage), values: v, version: tool.version, storage, ...("none" in lib ? { noLibrary: lib.none } : {}) };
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

/** `example-server:/srv/screens` → host and path (the pod's `computerLocation` rule). */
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
