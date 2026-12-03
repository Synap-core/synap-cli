/**
 * Synap Recorder's settings: `~/.synap/recorder.json`, the ONE schema (plan
 * e9fd2134 L1, decision 28c98429). The CLI writes the file validated; the
 * menu-bar app (`native/recorder/Sources/SynapRecorder/Settings.swift`) reads
 * it and falls back to these same defaults for a missing key.
 *
 * - `mode`: `all` records every clip and sends it; `buffer` keeps only the
 *   last `bufferMinutes` on the Mac and sends what `synap record keep` saves.
 * - `apps`: what is recorded, while it is in front. `bundleId`
 *   "default-browser" is the browser macOS opens links with; `windowTitle`
 *   narrows an app to its windows whose title contains that text ("Gmail").
 * - `destination`: the screen library on a computer reached over SSH (bytes
 *   never pass through the pod), or the pod itself.
 * - `key`: which key the sender writes to the pod with (`resolveRecorderKey`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { readJsonStrict, writeFileAtomic } from "../atomic-file.js";

/** The browser macOS opens https links with, resolved by the recorder app. */
export const DEFAULT_BROWSER = "default-browser";

const appRule = z
  .object({
    bundleId: z.string().min(1).max(200),
    name: z.string().min(1).max(200).optional(),
    windowTitle: z.string().min(1).max(200).optional(),
  })
  .strict();

export type AppRule = z.infer<typeof appRule>;

/**
 * Default apps. Bundle ids verified on 3 Dec 2026: `live.synap.browser`
 * (browser/electron-builder.yml `appId`, and /Applications/Synap.app),
 * `com.apple.mail` (/System/Applications/Mail.app). NOT verified:
 * `com.anthropic.claudefordesktop` (Claude's desktop app; not installed on the
 * Mac this was written on). Gmail is the default browser's windows titled
 * "Gmail".
 */
export const DEFAULT_APPS: AppRule[] = [
  { bundleId: "com.anthropic.claudefordesktop", name: "Claude" },
  { bundleId: "live.synap.browser", name: "Synap" },
  { bundleId: "com.apple.mail", name: "Mail" },
  { bundleId: DEFAULT_BROWSER, name: "Gmail", windowTitle: "Gmail" },
];

/** A host name for ssh/rsync: letters, digits, dot, dash, underscore, an optional `user@`; never a leading `-` (an option). */
export const SSH_HOST_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** An absolute remote path with no shell metacharacters, spaces or `..`. */
export const REMOTE_PATH_RE = /^\/(?:[A-Za-z0-9._-]+\/?)*$/;

const remotePath = z
  .string()
  .regex(REMOTE_PATH_RE, "an absolute path of letters, digits, '.', '_', '-' and '/'")
  .refine((p) => !p.split("/").includes(".."), "no '..' in the path");

const destination = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("library"),
      /** The pod entity wearing the `library` role (the Screen library). Empty until L3 creates it. */
      libraryId: z.string().default(""),
      sshHost: z.string().regex(SSH_HOST_RE, "a host name (or user@host) for ssh").default("devbox"),
      path: remotePath.default("/data/screen-library"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("pod"),
      workspaceId: z.string().min(1),
    })
    .strict(),
]);

const key = z
  .object({
    /**
     * - `computer` (default): this Mac's own key (device flow, `synap init`),
     *   attributed to the computer: the recorder is a program of this Mac.
     * - `cli`: whatever key `synap` uses in this shell (`resolveHubConfig`).
     * - `file`: a key kept in a 0600 file (`file`), e.g. a person key.
     */
    source: z.enum(["computer", "cli", "file"]).default("computer"),
    file: z.string().optional(),
  })
  .strict()
  .refine((k) => k.source !== "file" || Boolean(k.file), { message: "key.source 'file' needs key.file" });

export const recorderSettingsSchema = z
  .object({
    mode: z.enum(["all", "buffer"]).default("all"),
    bufferMinutes: z.number().positive().max(24 * 60).default(30),
    apps: z.array(appRule).max(50).default(DEFAULT_APPS),
    segment: z
      .object({
        idleSeconds: z.number().min(0).max(3600).default(120),
        maxMinutes: z.number().positive().max(120).default(10),
      })
      .strict()
      .default({}),
    video: z
      .object({
        fps: z.number().int().min(1).max(60).default(30),
        maxHeight: z.number().int().min(240).max(4320).default(1080),
        codec: z.enum(["h264", "hevc"]).default("h264"),
      })
      .strict()
      .default({}),
    audio: z.object({ mic: z.boolean().default(false) }).strict().default({}),
    destination: destination.default({ kind: "library", libraryId: "", sshHost: "devbox", path: "/data/screen-library" }),
    key: key.default({ source: "computer" }),
    /** Days a sent clip's local copy stays (0 = deleted once the library confirms it, decision D7). */
    keepLocalDays: z.number().min(0).max(365).default(0),
    /** The space `synap record promote` files a recording in (Content OS on the founder's pod). */
    promoteWorkspaceId: z.string().default(""),
  })
  .strict();

export type RecorderSettings = z.infer<typeof recorderSettingsSchema>;

export function defaultSettings(): RecorderSettings {
  return recorderSettingsSchema.parse({});
}

/** Every problem at once, one per line: `apps.0.bundleId: Required`. */
export function settingsProblems(err: z.ZodError): string[] {
  return err.issues.map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`);
}

/** Validate a parsed object; throws one Error naming every problem. */
export function parseSettings(raw: unknown, source = "recorder settings"): RecorderSettings {
  const res = recorderSettingsSchema.safeParse(raw ?? {});
  if (!res.success) {
    throw new Error(`${source} is not valid:\n  ${settingsProblems(res.error).join("\n  ")}`);
  }
  return res.data;
}

// ─── where things live ────────────────────────────────────────────────────────

export interface RecorderPaths {
  settings: string;
  root: string;
  recording: string;
  outbox: string;
  buffer: string;
  sent: string;
  state: string;
  log: string;
  ledger: string;
  appDir: string;
}

/** The same folders as the app's `RecorderPaths` (Settings.swift). */
export function recorderPaths(home: string = os.homedir()): RecorderPaths {
  const root = path.join(home, ".synap", "recorder");
  return {
    settings: path.join(home, ".synap", "recorder.json"),
    root,
    recording: path.join(root, "recording"),
    outbox: path.join(root, "outbox"),
    buffer: path.join(root, "buffer"),
    sent: path.join(root, "sent"),
    state: path.join(root, "state.json"),
    log: path.join(root, "recorder.log"),
    ledger: path.join(root, "sent.jsonl"),
    appDir: path.join(home, "Applications"),
  };
}

/** The settings on disk, validated; the defaults when the file does not exist. A broken file throws. */
export function loadSettings(paths: RecorderPaths = recorderPaths()): RecorderSettings {
  const raw = readJsonStrict(paths.settings);
  return parseSettings(raw ?? {}, paths.settings);
}

/** Write the settings validated, atomically (the app re-reads the file when it changes). */
export function saveSettings(settings: RecorderSettings, paths: RecorderPaths = recorderPaths()): RecorderSettings {
  const valid = parseSettings(settings, "the new settings");
  writeFileAtomic(paths.settings, JSON.stringify(valid, null, 2) + "\n", { mode: 0o600 });
  return valid;
}

/** The settings file, written with the defaults when it does not exist yet. */
export function ensureSettings(paths: RecorderPaths = recorderPaths()): RecorderSettings {
  if (fs.existsSync(paths.settings)) return loadSettings(paths);
  return saveSettings(defaultSettings(), paths);
}

/**
 * Set one setting by its dotted key (`synap record config set
 * segment.idleSeconds 60`). The value is read as JSON when it parses (60,
 * true, "hevc"), else as a string. The whole result is validated.
 */
export function setSetting(settings: RecorderSettings, dotted: string, rawValue: string): RecorderSettings {
  const keys = dotted.split(".").filter(Boolean);
  if (keys.length === 0) throw new Error("name a setting, e.g. segment.idleSeconds");
  if (keys.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) {
    throw new Error(`not a setting: ${dotted}`);
  }
  let value: unknown = rawValue;
  try {
    value = JSON.parse(rawValue);
  } catch {
    // Not JSON: the value is the plain string (`hevc`, `devbox`).
    value = rawValue;
  }
  const next = JSON.parse(JSON.stringify(settings)) as Record<string, unknown>;
  let cursor: Record<string, unknown> = next;
  for (const k of keys.slice(0, -1)) {
    const child = cursor[k];
    if (!child || typeof child !== "object" || Array.isArray(child)) throw new Error(`not a setting: ${dotted}`);
    cursor = child as Record<string, unknown>;
  }
  cursor[keys[keys.length - 1]] = value;
  return parseSettings(next, `${dotted}=${rawValue}`);
}

/** Add an app (or replace the rule for the same bundle id + window title). */
export function addApp(settings: RecorderSettings, rule: AppRule): RecorderSettings {
  const same = (a: AppRule) => a.bundleId === rule.bundleId && (a.windowTitle ?? "") === (rule.windowTitle ?? "");
  const apps = settings.apps.some(same) ? settings.apps.map((a) => (same(a) ? rule : a)) : [...settings.apps, rule];
  return parseSettings({ ...settings, apps });
}

/**
 * Remove apps by bundle id or name (case-insensitive name). `windowTitle`
 * narrows to that one rule. Returns the rules removed too: none removed is
 * the caller's to report, never a silent success.
 */
export function removeApp(
  settings: RecorderSettings,
  idOrName: string,
  windowTitle?: string
): { settings: RecorderSettings; removed: AppRule[] } {
  const wanted = idOrName.toLowerCase();
  const hit = (a: AppRule) =>
    (a.bundleId.toLowerCase() === wanted || (a.name ?? "").toLowerCase() === wanted) &&
    (windowTitle === undefined || (a.windowTitle ?? "") === windowTitle);
  const removed = settings.apps.filter(hit);
  return { settings: parseSettings({ ...settings, apps: settings.apps.filter((a) => !hit(a)) }), removed };
}
