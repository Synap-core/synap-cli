/**
 * synap import — "capture, but for files and URLs" (personal OS intake).
 *
 * Routing (INTAKE-CONSOLIDATION-PLAN Wave 1):
 *   - Superwhisper store-first     → lib/superwhisper-import (unchanged)
 *   - Single file OR single URL    → POST /capture/structure + /capture/execute
 *   - Any .csv (even ONE)          → its own `source: csv` batch on the table
 *                                    door below (a CSV is a table, never prose)
 *   - 2 text-like files
 *     (md / markdown / txt / csv)  → ONE batch via SYNCHRONOUS REST import:
 *         POST /import/analyze  → human review (or --yes / --dry-run)
 *         POST /import/apply    → materialize the EXACT previewed ops
 *   - ≥CORPUS_THRESHOLD (3) such
 *     files                        → ONE BACKGROUND job (the sync door times out):
 *         POST /import/enqueue-corpus  → { jobId }, returns immediately
 *         GET  /import/corpus-job/{id} → poll to "completed"
 *       On completion the result is ONE pending governed `import.graph`
 *       proposal — NOT stored entities. `--dry-run` never takes this door
 *       (enqueueing is itself a write).
 *   - Mixed binary/URL + text      → capture path for URLs/binaries;
 *                                    batch text via /import/* when N≥2
 *   - A binary whose base64 body
 *     would pass the pod's 10 MB
 *     request cap                  → stored whole as a `file` entity through the
 *                                    store-first door (lib/store-first-units):
 *                                    presigned PUT + ONE enqueue-units job. No
 *                                    text extraction (see binaryLane). Over the
 *                                    pod's per-mime file cap → skipped, with why.
 *
 * Never sends a body the pod refuses for its size (lib/pod-file-limits): a
 * refused item is skipped with its reason and the run goes on; the corpus
 * request is refused before sending when the whole corpus is over the cap.
 * The corpus run's pod-admin page (its session) is printed after the enqueue.
 *
 * Directory walks cap at DIR_FILE_CAP (sync analyze max); truncate is warned,
 * never silent. After expansion, batch-eligible text is also capped at
 * GLOBAL_BATCH_CAP (same ceiling) across all inputs — not only per-directory.
 * Workspace: --workspace. The batch and corpus doors never fall back to the
 * saved default space (an import names a space only when the person chose
 * one for it); the per-file capture door still does (it has no per-item
 * routing). Project from --project (or cfg); session from --session.
 *
 * Optional --home-map gives each matching batch item its own space (the
 * import item's `workspaceId`, which the pod checks against the key's grant).
 * Example:
 *   --home-map "Projects=Builder,Posts=Content OS"
 * sends `5. Projects/foo.md` with Builder's id. No product defaults —
 * user-supplied pairs only. It applies to the corpus door too (the job
 * forwards `items` verbatim). An item with no space, from a key limited to
 * spaces, is refused by the pod by its path: printed as "needs a home".
 *
 * No Company OS coupling — pure personal intake doors.
 */

import chalk from "chalk";
import { readFileSync, statSync, readdirSync, existsSync, realpathSync, mkdirSync, type Dirent } from "node:fs";
import { extname, basename, join, relative } from "node:path";
import { readJsonStrict, writeFileAtomic } from "../lib/atomic-file.js";
import { createHash } from "node:crypto";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { log } from "../utils/logger.js";
import {
  resolveHubConfig,
  resolveUserId,
  hubGet,
  hubPost,
  resolveActiveSessionId,
  type HubConfig,
  HubError,
  renderHubError,
} from "../lib/hub-client.js";
import { unwrapList } from "../lib/unwrapList.js";
import { pollForApproval } from "../lib/approval-poll.js";
import { FLOW } from "../lib/next-steps.js";
import {
  fetchEffectiveIdentity,
  isAgentReviewRejection,
  proposalWebLink,
} from "../lib/credential-class.js";
import { formatLaneLine, resolveWorkspaceName, type LaneReport } from "../lib/capture-lane.js";
import {
  isDegraded,
  degradedMessage,
  podSaid,
  sourceKept,
  readCaptureExecute,
  formatWorkspaceRouting,
  formatPendingWorkspaceSwitch,
  headlessPlacementFields,
  projectRoutingHints,
  workspaceRoutingHints,
  type StructureResult,
  type ExecuteResult,
} from "../lib/capture-structure.js";
import { openUrl as podOpenUrl } from "@synap-core/hub-rest-client";
import { podAdminOrigin } from "../lib/safe-open.js";
import {
  BodyTooLargeError,
  CORPUS_BODY_MAX_BYTES,
  POD_BODY_MAX_BYTES,
  assertBodyFits,
  formatBytes,
  maxUploadBytesForMime,
  payloadTooLargeMessage,
  podStoresMimeType,
} from "../lib/pod-file-limits.js";
import {
  fileUnitKey,
  storeFilesFirst,
  type StoreFirstFile,
} from "../lib/store-first-units.js";

export interface ImportOpts {
  workspace?: string;
  project?: string;
  dryRun?: boolean;
  yes?: boolean;
  session?: boolean;
  json?: boolean;
  podUrl?: string;
  apiKey?: string;
  /**
   * Preferred-home map: comma-separated `folder=workspaceNameOrId`. A file
   * whose path holds that folder as whole segments (case-insensitive, see
   * homeForPath) is sent with that space as its own `workspaceId`.
   */
  homeMap?: string;
  /**
   * Stable identity of the import root (`--source-id`). Sent on the analyze
   * and enqueue-corpus requests so a re-run of the same folder updates the
   * same entities instead of duplicating them. Default: derived per folder.
   */
  sourceId?: string;
  /** Adapter name: "superwhisper" enables paired store-first path. */
  source?: string;
  /** Skip AI structure; store corpus units (Superwhisper). */
  storeFirst?: boolean;
  withAudio?: boolean;
  /**
   * Preserve the ORIGINAL file alongside the entities the AI derived from it.
   *
   * Default (absent) is extract-and-discard: the bytes are read for structuring
   * and then dropped, so an imported PDF produced entities with no `documentId`
   * and no source document — dogfooding an import of a real PDF found exactly
   * that. `--with-audio` is NOT this: it is Superwhisper-adapter-specific and
   * only rides the store-first path. This flag threads `keepRaw` + the bytes
   * through the SAME `capture.execute` disposition the browser uses.
   */
  keepRaw?: boolean;
  limit?: number;
  concurrency?: number;
  resume?: boolean;
  /** `--no-ai` sets false: each file is one note, nothing drawn out of it. */
  ai?: boolean;
  /**
   * `--engine draw|units`: how the pod draws records out of the notes (plan
   * 4ad38d8f). Absent: the pod's default. Sent only when the AI reads them.
   */
  engine?: string;
  /** `--job-status <uuid>`: re-poll a background corpus job instead of importing. */
  jobStatus?: string;
}

// ─── input classification ─────────────────────────────────────────────────────

const TEXT_LIKE = new Set([".md", ".markdown", ".txt", ".csv", ".json", ".html", ".htm"]);

/** Extensions eligible for the multi-file REST /import/analyze batch path. */
const BATCH_TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".csv"]);

const MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_RE = /^https?:\/\//i;

/**
 * Cap on files pulled from a single directory — log + truncate, never silently drop.
 * Aligned with sync /import/analyze max items (2000).
 */
const DIR_FILE_CAP = 2000;

/**
 * Global cap on batch-eligible text items across ALL inputs (not only one dir).
 * Same ceiling as sync /import/analyze max items.
 */
const GLOBAL_BATCH_CAP = 2000;

/** Generous timeout: deep vault structure can take minutes on large corpora. */
const IMPORT_ANALYZE_TIMEOUT_MS = 300_000;
const IMPORT_APPLY_TIMEOUT_MS = 120_000;

/**
 * At or above this many batch-eligible text files, route to the BACKGROUND
 * corpus door (`POST /import/enqueue-corpus`) instead of the synchronous
 * `/import/analyze`.
 *
 * Why 3, measured rather than guessed: 3 markdown files complete in ~2m01s on
 * the background worker, and the SAME 3 files fail 0/5 through /import/analyze,
 * each dying at 45–48s against the pod's 45s request timeout. So 3 is the
 * smallest N at which the synchronous door is observed to be unusable.
 *
 * Below it (1–2 files) the synchronous path stays: it is proven to work at that
 * size and it is strictly more interactive — it renders the operation list, the
 * multi-home placement and the quality report, then applies on a y/N confirm.
 * The corpus door can offer none of that; it returns a job handle and files ONE
 * governed proposal for later review. Routing everything through it would trade
 * a working interactive preview for a background job on inputs that never
 * needed one.
 */
export const CORPUS_THRESHOLD = 3;

/**
 * The most notes a `--dry-run` reads with the AI. A preview is the synchronous
 * door and the AI reads a note in seconds to a minute: 239 notes ran past the
 * 300 s wait (dogfood, 14 Dec 2026). Above it the preview reads the files
 * without the AI and says so; the import itself reads every note with it.
 */
export const DRY_RUN_AI_MAX_NOTES = 25;

/**
 * Does a batch of notes go through the AI step? Yes by default: a vault
 * import structures its notes (founder, 14 Dec 2026: "a note on obsidian
 * could become a note on the pod, but possibly an entity too, a view, a doc,
 * and everything is properly connected"), on BOTH doors, so a preview reads
 * the way the import does. `--no-ai` reads each file as one note. A CSV is a
 * table: its own plan types it. A large preview reads without the AI
 * (`DRY_RUN_AI_MAX_NOTES`).
 */
export function batchReadsWithAi(args: {
  ai?: boolean;
  source: string;
  dryRun?: boolean;
  fileCount: number;
}): boolean {
  if (args.ai === false || args.source === "csv") return false;
  return !(args.dryRun && args.fileCount > DRY_RUN_AI_MAX_NOTES);
}

/** Gap between corpus-job polls. 12 req/min — well under the hub RPM budget. */
const CORPUS_POLL_INTERVAL_MS = 5_000;
/** Heartbeat cadence for the human progress line (poll ticks are quieter). */
const CORPUS_PROGRESS_EVERY_MS = 30_000;
/** Observed worker throughput: 3 files → ~2m01s ≈ 40s/file. Rounded up. */
const CORPUS_MS_PER_ITEM = 45_000;
/** Never wait less than this, even for a 3-file corpus. */
const CORPUS_MIN_WAIT_MS = 10 * 60_000;
/**
 * Never block a terminal longer than this. Hitting it is NOT a failure — the
 * job keeps running server-side and the CLI prints how to re-poll.
 */
const CORPUS_MAX_WAIT_MS = 2 * 60 * 60_000;

/** The pod's `sourceRootId` shape (analyze + enqueue-corpus). */
export const SOURCE_ROOT_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

/** The pod's import engines (`engine` on analyze + enqueue-corpus). */
export const IMPORT_ENGINES = ["draw", "units"] as const;
export type ImportEngine = (typeof IMPORT_ENGINES)[number];

/** Throws a person-readable error when `--engine` names no engine of the pod. */
export function validateEngine(name: string): ImportEngine {
  const found = IMPORT_ENGINES.find((e) => e === name);
  if (!found) throw new Error(`Invalid --engine '${name}'. Use one of: ${IMPORT_ENGINES.join(", ")}.`);
  return found;
}

/** Says once, on stderr (so `--json` stays clean), why `--engine` does nothing. */
function sayEngineIgnored(why: string): void {
  console.error(chalk.yellow(`--engine is ignored here: ${why}`));
}

type Finding = { id?: string; severity?: string; message?: string };

const SEVERITY_RANK: Record<string, number> = { blocker: 0, error: 0, warn: 1, info: 2 };
const FINDINGS_SHOWN = 8;
const FINDING_MESSAGE_CAP = 300;

/** The findings a person reads: the gravest first, long messages clipped (`--json` keeps all). */
function shownFindings(findings: Finding[]): Finding[] {
  const rank = (f: Finding) => SEVERITY_RANK[f.severity ?? "info"] ?? SEVERITY_RANK.info;
  return [...findings]
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, FINDINGS_SHOWN)
    .map((f) =>
      f.message && f.message.length > FINDING_MESSAGE_CAP
        ? { ...f, message: `${f.message.slice(0, FINDING_MESSAGE_CAP - 1)}…` }
        : f
    );
}

/** Throws a person-readable error when `--source-id` is not a valid id. */
export function validateSourceId(id: string): string {
  if (!SOURCE_ROOT_ID_RE.test(id)) {
    throw new Error(
      `Invalid --source-id '${id}'. Use 1-200 characters from letters, digits, '.', '_', ':' and '-'.`
    );
  }
  return id;
}

/**
 * The one file the import writes into the person's folder (notes are never
 * edited): it keeps the folder's import id, so a moved or copied folder is
 * still the same import. A dot folder, so the walk never imports it.
 */
const SOURCE_ID_FILE = [".synap", "import-source.json"];

const SOURCE_ID_ABOUT =
  "The id Synap uses to recognise this folder when you import it again; safe to keep.";

type KeptSourceId =
  | { state: "held"; id: string }
  | { state: "none" }
  | { state: "unreadable"; why: string };

/** A file that cannot be read or parsed is `unreadable`, never `none`: it is not overwritten. */
function readSourceIdFile(dir: string): KeptSourceId {
  try {
    const id = readJsonStrict<{ sourceId?: unknown }>(join(dir, ...SOURCE_ID_FILE))?.sourceId;
    return typeof id === "string" && SOURCE_ROOT_ID_RE.test(id) ? { state: "held", id } : { state: "none" };
  } catch (e) {
    const cause = (e as { cause?: Error }).cause ?? (e as Error);
    return { state: "unreadable", why: cause.message };
  }
}

/** Write the id into the folder, unless its file already holds one or cannot be read. */
function keepSourceId(dir: string, id: string, onFail: (message: string) => void): void {
  if (readSourceIdFile(dir).state !== "none") return;
  const file = join(dir, ...SOURCE_ID_FILE);
  try {
    // Default modes, not writeFileAtomic's private ones: a shared folder stays readable.
    mkdirSync(join(dir, SOURCE_ID_FILE[0]), { recursive: true });
    writeFileAtomic(file, JSON.stringify({ sourceId: id, about: SOURCE_ID_ABOUT }, null, 2) + "\n", { mode: 0o644 });
  } catch (e) {
    onFail(
      `Could not write ${file} (${(e as Error).message}): if you move this folder, import it with --source-id ${id}.`
    );
  }
}

/**
 * Id of an import root that keeps none yet: `dir:` + 16 hex of sha256(realpath).
 */
export function deriveSourceRootId(dir: string): string {
  // `.native` returns the folder's on-disk casing: on a case-insensitive disk
  // (macOS) `~/notes` and `~/Notes` are one folder and must be one id.
  const canonical = realpathSync.native(dir);
  return `dir:${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}

/**
 * The id this run sends: `--source-id` when given; else, for exactly ONE
 * directory input (whose item paths are relative to that root), the id the
 * folder keeps, or the derived one.
 * Several inputs or a lone file have no single root whose relative paths are
 * stable, so they send none (the pod then keeps its old per-run behaviour).
 */
export function resolveSourceRootId(
  inputs: string[],
  explicit?: string,
  /**
   * Told when the folder exists but could not be read (stat or realpath
   * failed): the run then sends no id, and the person must hear why, since a
   * re-run will not update the same entities.
   */
  onUnreadable?: (message: string) => void
): string | undefined {
  if (explicit !== undefined) return validateSourceId(explicit);
  if (inputs.length !== 1) return undefined;
  const only = inputs[0];
  if (URL_RE.test(only) || !existsSync(only)) return undefined;
  try {
    if (!statSync(only).isDirectory()) return undefined;
    const kept = readSourceIdFile(only);
    if (kept.state === "held") return kept.id;
    if (kept.state === "unreadable") {
      onUnreadable?.(
        `Could not read ${join(only, ...SOURCE_ID_FILE)} (${kept.why}), so this import uses an id made from ` +
          `the folder's path. The file was left as it is.`
      );
    }
    return deriveSourceRootId(only);
  } catch (e) {
    onUnreadable?.(
      `Could not read the folder ${only} (${(e as Error).message}), so this import has no source id: ` +
        `a later import of it will not update the same entries. Pass --source-id <id> to give it one.`
    );
    return undefined;
  }
}

type ImportSource = "obsidian" | "markdown" | "csv";

type ImportItem =
  | { kind: "url"; label: string; url: string }
  | {
      kind: "file";
      label: string;
      /** Source-relative path for /import/analyze (vault structure). */
      path: string;
      file: { content: string; mimeType: string; filename: string; encoding: "base64" | "utf8" };
    }
  /**
   * A binary too big for the capture door's JSON body: stored whole as a file
   * entity through the store-first door (its bytes are never read here).
   */
  | { kind: "store-first"; label: string; path: string; file: StoreFirstFile & { key: string } };

type BatchTextItem = {
  path: string;
  content: string;
  label: string;
  /** The space --home-map gives this item (sent as the item's own workspaceId). */
  workspaceId?: string;
};

/** Wire shape from POST /import/analyze (Wave 1 REST → ImportOrchestrator). */
interface ImportAnalyzeResult {
  workspaceId?: string | null;
  source?: string;
  mode?: string;
  proposalId?: string | null;
  sessionId?: string | null;
  operations?: unknown[];
  summary?: string;
  stats?: Record<string, unknown>;
  droppedReferences?: number;
  aiTyped?: number;
  tablePlan?: unknown;
  /** Multi-home placement summary (create_entity destinations). */
  homes?: {
    byWorkspace?: Record<string, number>;
    podWide?: number;
    byProject?: Record<string, number>;
    multiHome?: boolean;
  };
  /** Continuous-improvement quality report (stored on proposal too). */
  quality?: {
    score?: number;
    summary?: string;
    counts?: Record<string, unknown>;
    hierarchy?: Record<string, unknown>;
    findings?: Array<{ id?: string; severity?: string; message?: string }>;
    nextUpgrades?: string[];
  };
  [key: string]: unknown;
}

/** Wire shape from POST /import/apply. */
interface ImportApplyResult {
  workspaceId?: string | null;
  source?: string;
  created?: number;
  linked?: number;
  [key: string]: unknown;
}

function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Room a `/capture/structure` body needs around the base64 file: userId,
 * workspace and session ids, filename, mime type and the JSON keys. Generous on
 * purpose: the real body is measured again before it is sent.
 */
const CAPTURE_BODY_OVERHEAD_BYTES = 16 * 1024;

export type BinaryLane =
  | { lane: "capture" }
  | { lane: "store-first" }
  | { lane: "skip"; reason: string };

/**
 * Which door a binary file (pdf, image, audio, video…) takes, by its size.
 *
 *  - capture: its base64 JSON body fits the pod's 10 MB request cap, so the
 *    capture door can extract its text and structure entities from it (the
 *    path every binary took before);
 *  - store-first: too big for that body (over ~7.5 MB of bytes) but within the
 *    pod's file cap for its type: stored whole as a file entity, uploaded
 *    straight to storage. No text is extracted — the capture door is the only
 *    one that extracts, and it cannot take this body;
 *  - skip: over the pod's file cap for its type, or a type its file store
 *    refuses. Never sent; the reason is reported.
 */
export function binaryLane(size: number, mimeType: string): BinaryLane {
  const base64Bytes = 4 * Math.ceil(size / 3);
  if (base64Bytes + CAPTURE_BODY_OVERHEAD_BYTES <= POD_BODY_MAX_BYTES) return { lane: "capture" };
  const cap = maxUploadBytesForMime(mimeType);
  if (size > cap) {
    return {
      lane: "skip",
      reason: `${formatBytes(size)} is over the pod's ${formatBytes(cap)} limit for ${mimeType} files`,
    };
  }
  if (!podStoresMimeType(mimeType)) {
    return {
      lane: "skip",
      reason:
        `${formatBytes(size)} is too big to send for reading (${formatBytes(POD_BODY_MAX_BYTES)} request cap), ` +
        `and the pod does not accept ${mimeType} files to keep whole`,
    };
  }
  return { lane: "store-first" };
}

/**
 * Read a single file into an ImportItem (utf8 for text-like, base64 otherwise).
 * A binary too big for the capture body is not read: it becomes a store-first
 * item, or a skip with its reason.
 */
function fileToItem(path: string, displayPath?: string): ImportItem | { kind: "skip"; label: string; reason: string } {
  const ext = extname(path).toLowerCase();
  const filename = basename(path);
  const mimeType = mimeFor(path);
  const rel = displayPath ?? path;
  if (TEXT_LIKE.has(ext)) {
    return {
      kind: "file",
      label: rel,
      path: rel,
      file: { content: readFileSync(path, "utf8"), mimeType, filename, encoding: "utf8" },
    };
  }
  const st = statSync(path);
  const lane = binaryLane(st.size, mimeType);
  if (lane.lane === "skip") return { kind: "skip", label: rel, reason: lane.reason };
  if (lane.lane === "store-first") {
    return {
      kind: "store-first",
      label: rel,
      path: rel,
      file: {
        key: fileUnitKey(path, st.size, st.mtimeMs),
        label: rel,
        absPath: path,
        filename,
        mimeType,
        size: st.size,
        properties: { importPath: rel },
      },
    };
  }
  return {
    kind: "file",
    label: rel,
    path: rel,
    file: { content: readFileSync(path).toString("base64"), mimeType, filename, encoding: "base64" },
  };
}

/** Recursively collect files under a directory, skipping node_modules/.git/dotfiles. */
function walkDir(dir: string, acc: string[]): void {
  if (acc.length >= DIR_FILE_CAP) return;
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
  } catch {
    return;
  }
  for (const e of entries) {
    if (acc.length >= DIR_FILE_CAP) return;
    if (e.name.startsWith(".")) continue; // dotfiles + dot-dirs (.git, .env, …)
    if (e.name === "node_modules") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      walkDir(full, acc);
    } else if (e.isFile()) {
      acc.push(full);
    }
  }
}

/**
 * Expand the raw CLI inputs into a flat list of import items. Returns the items
 * plus any per-input failures (missing paths) and a `truncated` flag if a
 * directory exceeded DIR_FILE_CAP.
 */
function expandInputs(inputs: string[]): {
  items: ImportItem[];
  failures: { label: string; error: string }[];
  /** Files never sent, each with why (too big for every door, refused type). */
  skipped: { label: string; reason: string }[];
  truncated: boolean;
} {
  const items: ImportItem[] = [];
  const failures: { label: string; error: string }[] = [];
  const skipped: { label: string; reason: string }[] = [];
  let truncated = false;
  const take = (item: ReturnType<typeof fileToItem>) => {
    if (item.kind === "skip") skipped.push({ label: item.label, reason: item.reason });
    else items.push(item);
  };

  for (const raw of inputs) {
    if (URL_RE.test(raw)) {
      items.push({ kind: "url", label: raw, url: raw });
      continue;
    }
    if (!existsSync(raw)) {
      failures.push({ label: raw, error: "no such file, directory, or URL" });
      continue;
    }
    let st;
    try {
      st = statSync(raw);
    } catch (e) {
      failures.push({ label: raw, error: (e as Error).message });
      continue;
    }
    if (st.isDirectory()) {
      const files: string[] = [];
      walkDir(raw, files);
      if (files.length >= DIR_FILE_CAP) truncated = true;
      for (const f of files) {
        try {
          // Preserve vault-relative paths so wikilink/relation resolution works.
          const rel = relative(raw, f) || basename(f);
          take(fileToItem(f, rel));
        } catch (e) {
          failures.push({ label: f, error: (e as Error).message });
        }
      }
    } else {
      try {
        take(fileToItem(raw));
      } catch (e) {
        failures.push({ label: raw, error: (e as Error).message });
      }
    }
  }
  return { items, failures, skipped, truncated };
}

/** True when this item can join a multi-file /import/analyze batch. */
function isBatchTextItem(item: ImportItem): item is ImportItem & { kind: "file" } {
  if (item.kind !== "file") return false;
  if (item.file.encoding !== "utf8") return false;
  const ext = extname(item.path).toLowerCase() || extname(item.file.filename).toLowerCase();
  return BATCH_TEXT_EXTS.has(ext);
}

/**
 * Source heuristic for the batch door:
 *   - any .csv → "csv"
 *   - mostly .md/.markdown → "markdown"
 *   - default → "markdown"
 */
function sourceForBatchItems(items: BatchTextItem[]): ImportSource {
  if (items.some((i) => i.path.toLowerCase().endsWith(".csv"))) return "csv";
  const mdCount = items.filter((i) => /\.(md|markdown)$/i.test(i.path)).length;
  if (mdCount * 2 >= items.length) return "markdown";
  return "markdown";
}

/**
 * Which batch-eligible files go through the table/batch door, and in which
 * batches:
 *   - every CSV, even a lone one, in ONE `source: csv` batch. A CSV is a TABLE:
 *     the batch door builds a column→kind plan for it, while the single-file
 *     capture door reads it as free text (a 1,500-row contacts export came back
 *     as one degraded note filed in the wrong space). Keeping CSVs apart also
 *     stops a mixed md + csv batch from parsing the markdown as CSV.
 *   - the other text files in ONE batch when there are ≥2; a lone one stays on
 *     the capture door (unchanged).
 */
export function groupBatchFiles<T extends { path: string }>(
  files: T[]
): { batches: T[][]; single: T[] } {
  const isCsv = (f: T) => f.path.toLowerCase().endsWith(".csv");
  const csv = files.filter(isCsv);
  const text = files.filter((f) => !isCsv(f));
  const batches: T[][] = [];
  if (csv.length > 0) batches.push(csv);
  if (text.length >= 2) batches.push(text);
  return { batches, single: text.length >= 2 ? [] : text };
}

function toBatchTextItem(item: ImportItem & { kind: "file" }): BatchTextItem {
  return {
    path: item.path,
    content: item.file.content,
    label: item.label,
  };
}

// Structure/execute wire shapes + the degraded/execute interpreters are shared
// with `synap capture` in lib/capture-structure.ts (ONE mirror, no drift).

// ─── --home-map (a space per item) ────────────────────────────────────────────

type HomeMapPair = { pathSubstring: string; workspace: string };
/** Resolved map: path substring → the workspace's id (and name, for messages). */
type ResolvedHomeMapEntry = {
  pathSubstring: string;
  workspaceId: string;
  workspaceName: string;
};

/**
 * Parse `--home-map "Projects=Builder,Posts=Content OS"` into pairs.
 * Values may be workspace names or UUIDs (resolved later).
 */
export function parseHomeMap(raw: string): HomeMapPair[] {
  const pairs: HomeMapPair[] = [];
  // Split on commas that separate pairs. Values may contain spaces but not commas.
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || eq === trimmed.length - 1) {
      throw new Error(
        `Invalid --home-map entry '${trimmed}'. Expected pathSubstring=workspaceNameOrId ` +
          `(e.g. Projects=Builder,Posts=Content OS).`
      );
    }
    const pathSubstring = trimmed.slice(0, eq).trim();
    const workspace = trimmed.slice(eq + 1).trim();
    if (!pathSubstring || !workspace) {
      throw new Error(
        `Invalid --home-map entry '${trimmed}'. Both pathSubstring and workspace are required.`
      );
    }
    pairs.push({ pathSubstring, workspace });
  }
  if (pairs.length === 0) {
    throw new Error(
      `Empty --home-map. Expected pathSubstring=workspaceNameOrId pairs ` +
        `(e.g. Projects=Builder,Posts=Content OS).`
    );
  }
  return pairs;
}

/**
 * Resolve home-map values (names or ids) to the person's workspaces. Pure:
 * `workspaces` is the `/workspaces` list. Throws naming what is available.
 */
export function resolveHomeMapPairs(
  pairs: HomeMapPair[],
  workspaces: Array<Record<string, unknown>>
): ResolvedHomeMapEntry[] {
  const names = workspaces.map((w) => String(w.name ?? w.id)).join(", ");
  return pairs.map(({ pathSubstring, workspace }) => {
    const match = UUID_RE.test(workspace)
      ? workspaces.find((w) => String(w.id) === workspace)
      : workspaces.find(
          (w) => String(w.name ?? "").toLowerCase() === workspace.toLowerCase()
        );
    if (!match) {
      throw new Error(
        `Home-map workspace '${workspace}' not found.${names ? ` Available: ${names}` : ""}`
      );
    }
    return {
      pathSubstring,
      workspaceId: String(match.id),
      workspaceName: String(match.name ?? match.id),
    };
  });
}

async function resolveHomeMap(
  pairs: HomeMapPair[],
  cfg: HubConfig
): Promise<ResolvedHomeMapEntry[]> {
  const res = (await hubGet("/workspaces", {}, cfg)) as Record<string, unknown>;
  return resolveHomeMapPairs(pairs, unwrapList<Record<string, unknown>>(res, ["workspaces"]));
}

/** A folder's leading order number, as in a PARA vault: "5. Projects", "01 - Inbox". */
const ORDER_PREFIX_RE = /^\d{1,3}\s*[.)_-]\s*/;

/** Path segments, lower-cased, `\` or `/` separated, empty ones dropped. */
function segmentsOf(path: string): string[] {
  return path
    .toLowerCase()
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** One path segment against one key segment: equal, or equal once its order number is dropped. */
function segmentMatches(segment: string, key: string): boolean {
  return segment === key || segment.replace(ORDER_PREFIX_RE, "") === key;
}

/**
 * The home-map entry for `path`: the first pair whose key is a run of WHOLE
 * path segments (case-insensitive; "Projects" or "Areas/Health"), else
 * undefined. A segment also matches without its order number ("5. Projects"
 * matches "Projects"). Never a substring: "Posts" does not match "Reposts/".
 */
export function homeForPath(
  path: string,
  map: ResolvedHomeMapEntry[]
): ResolvedHomeMapEntry | undefined {
  if (map.length === 0 || !path) return undefined;
  const segs = segmentsOf(path);
  return map.find(({ pathSubstring }) => {
    const key = segmentsOf(pathSubstring);
    if (key.length === 0 || key.length > segs.length) return false;
    for (let i = 0; i + key.length <= segs.length; i++) {
      if (key.every((k, j) => segmentMatches(segs[i + j], k))) return true;
    }
    return false;
  });
}

/** Give each batch item its home-map space (paths are never rewritten). */
export function applyHomeMapToBatchItems(
  items: BatchTextItem[],
  map: ResolvedHomeMapEntry[]
): BatchTextItem[] {
  if (map.length === 0) return items;
  return items.map((i) => {
    const home = homeForPath(i.path, map);
    return home ? { ...i, workspaceId: home.workspaceId } : i;
  });
}

/** The import items as the pod's import doors take them. */
function wireItems(
  items: BatchTextItem[]
): Array<{ path: string; content: string; workspaceId?: string }> {
  return items.map((i) => ({
    path: i.path,
    content: i.content,
    ...(i.workspaceId ? { workspaceId: i.workspaceId } : {}),
  }));
}

/**
 * The pod's "needs a home" refusal (a key limited to spaces, an item with no
 * space) as lines a person can act on: the items, one per line, read from the
 * refusal's structured list (`needsAHome` in the 403 body, never split out of
 * the sentence: a file name may hold a comma), then the three ways to give
 * each a home. Null for any other error.
 */
export function needsAHomeLines(e: unknown): string[] | null {
  const body = e instanceof HubError ? e.body : undefined;
  const list =
    body && typeof body === "object" && Array.isArray((body as { needsAHome?: unknown }).needsAHome)
      ? ((body as { needsAHome: unknown[] }).needsAHome.map(String) as string[])
      : null;
  if (!list) return null;
  const rawCount = Number((body as { needsAHomeCount?: unknown }).needsAHomeCount);
  const count = Number.isFinite(rawCount) && rawCount >= list.length ? rawCount : list.length;
  const more = count - list.length;
  return [
    `${count} item${count === 1 ? " has" : "s have"} no space this key may write, so nothing was imported:`,
    ...list.map((p) => `  - ${p}`),
    ...(more > 0 ? [`  … and ${more} more`] : []),
    `Give each a home: --workspace <space>, --home-map "Folder=Space", or an item workspaceId.`,
  ];
}

// ─── workspace / project name → id resolution ─────────────────────────────────

/** Resolve a --workspace value (id or name) to a workspace id. Throws if unknown. */
async function resolveWorkspaceArg(value: string, cfg: HubConfig): Promise<string> {
  if (UUID_RE.test(value)) return value;
  const res = (await hubGet("/workspaces", {}, cfg)) as Record<string, unknown>;
  const list = unwrapList<Record<string, unknown>>(res, ["workspaces"]);
  const match = list.find((w) => String(w.name ?? "").toLowerCase() === value.toLowerCase());
  if (!match) {
    const names = list.map((w) => String(w.name ?? w.id)).join(", ");
    throw new Error(`Workspace '${value}' not found.${names ? ` Available: ${names}` : ""}`);
  }
  return String(match.id);
}

/** Resolve a --project value (id or name) to a project id. Throws if unknown. */
async function resolveProjectArg(value: string, cfg: HubConfig): Promise<string> {
  if (UUID_RE.test(value)) return value;
  // GET /projects returns a raw array (no envelope).
  const res = (await hubGet("/projects", {}, cfg)) as unknown;
  const list = unwrapList<Record<string, unknown>>(res, ["projects"]);
  const match = list.find((p) => String(p.name ?? "").toLowerCase() === value.toLowerCase());
  if (!match) {
    const names = list.map((p) => String(p.name ?? p.id)).join(", ");
    throw new Error(`Project '${value}' not found.${names ? ` Available: ${names}` : ""}`);
  }
  return String(match.id);
}

// ─── rendering ─────────────────────────────────────────────────────────────────

function renderProposals(result: StructureResult): void {
  const proposals = result.proposals ?? [];
  if (proposals.length === 0) {
    log.dim("No entity proposals extracted.");
    return;
  }
  log.heading("Would create");
  const typeW = Math.min(18, Math.max(6, ...proposals.map((p) => p.profileSlug.length)));
  const titleW = Math.min(48, Math.max(10, ...proposals.map((p) => p.title.length)));
  console.log(
    "  " +
      [chalk.bold("#".padEnd(3)), chalk.bold("Type".padEnd(typeW)), chalk.bold("Title".padEnd(titleW))].join("  ")
  );
  console.log("  " + chalk.dim("-".repeat(3 + 2 + typeW + 2 + titleW)));
  for (let i = 0; i < proposals.length; i++) {
    const p = proposals[i];
    console.log(
      "  " +
        [
          chalk.dim(String(i + 1).padEnd(3)),
          chalk.cyan(p.profileSlug.slice(0, typeW).padEnd(typeW)),
          p.title.slice(0, titleW).padEnd(titleW),
        ].join("  ")
    );
    if (p.description) log.dim(`     ${p.description.slice(0, 80)}`);
  }
  const rels = result.relations ?? [];
  if (rels.length > 0) {
    log.blank();
    log.dim(`  ${rels.length} relation${rels.length !== 1 ? "s" : ""} will be created.`);
  }
}

function pct(c?: number | null): string {
  return typeof c === "number" ? ` (${Math.round(c * 100)}%)` : "";
}

/** Print the AI's proposed workspace/project routing for this item. */
function renderRouting(result: StructureResult, wsOverride?: string, projOverride?: string): void {
  // The pod's NAME for its pick, with its confidence once (never a raw id
  // when the name is known). An override is the user's own id, shown as given.
  const ws = wsOverride ? `${wsOverride} (override)` : formatWorkspaceRouting(result);
  const proj = projOverride ?? result.targetProjectId ?? null;
  const projSrc = projOverride ? " (override)" : pct(result.targetProjectConfidence);
  log.dim(`  → workspace: ${ws ?? "pod-wide / unclear"}`);
  if (result.targetWorkspaceReason && !wsOverride) log.dim(`      ${result.targetWorkspaceReason.slice(0, 90)}`);
  log.dim(`  → project:   ${proj ?? "none / unclear"}${projSrc}`);
  if (result.targetProjectReason && !projOverride) log.dim(`      ${result.targetProjectReason.slice(0, 90)}`);
}

function renderBatchAnalyze(result: ImportAnalyzeResult, fileCount: number, source: ImportSource): void {
  const ops = result.operations ?? [];
  log.heading(`▸ Batch import (${fileCount} file${fileCount !== 1 ? "s" : ""}, source=${source})`);
  if (result.summary) log.info(`  ${result.summary}`);
  log.dim(
    `  ${ops.length} operation${ops.length !== 1 ? "s" : ""}` +
      (result.mode ? ` · mode ${result.mode}` : "") +
      (result.proposalId ? ` · proposal ${result.proposalId}` : "") +
      (result.sessionId ? ` · session ${result.sessionId}` : "")
  );
  if (result.stats && typeof result.stats === "object") {
    const s = result.stats;
    const bits: string[] = [];
    if (s.entityCount != null) bits.push(`${s.entityCount} entities`);
    if (s.relationCount != null) bits.push(`${s.relationCount} relations`);
    if (s.itemCount != null) bits.push(`${s.itemCount} items`);
    if (s.typeCount != null) bits.push(`${s.typeCount} types`);
    if (s.itemsProcessed != null) bits.push(`${s.itemsProcessed} processed`);
    if (bits.length > 0) log.dim(`  stats: ${bits.join(" · ")}`);
  }
  // Multi-home: show where create_entity ops will land (per-op targetWorkspaceId).
  const homes = result.homes;
  if (homes && typeof homes === "object") {
    const parts: string[] = [];
    for (const [wid, n] of Object.entries(homes.byWorkspace ?? {})) {
      parts.push(`${wid.slice(0, 8)}…×${n}`);
    }
    if (homes.podWide && homes.podWide > 0) parts.push(`pod-wide×${homes.podWide}`);
    if (parts.length > 0) {
      log.info(
        `  homes${homes.multiHome ? " (multi)" : ""}: ${parts.join(" · ")}`
      );
    }
    const proj = homes.byProject ?? {};
    const projParts = Object.entries(proj).map(
      ([pid, n]) => `${pid.slice(0, 8)}…×${n}`
    );
    if (projParts.length > 0) log.dim(`  projects: ${projParts.join(" · ")}`);
  } else if (result.workspaceId) {
    log.dim(`  → workspace: ${result.workspaceId}`);
  }

  // Quality report — refuse / improve / apply loop
  const q = result.quality;
  if (q && typeof q.score === "number") {
    log.info(`  ${q.summary ?? `quality ${q.score}/100`}`);
    const findings = q.findings ?? [];
    for (const f of shownFindings(findings)) {
      const tag = (f.severity ?? "info").toUpperCase();
      log.dim(`    [${tag}] ${f.message ?? f.id}`);
    }
    const ups = q.nextUpgrades ?? [];
    if (ups.length > 0) {
      log.info("  next upgrades:");
      for (const u of ups.slice(0, 5)) log.dim(`    → ${u}`);
    }
    if (result.proposalId) {
      log.dim(
        `  proposal ${result.proposalId} holds this report: decline it, re-import with the upgrades, or approve it when the score looks good`
      );
    }
  }
}

// ─── per-item pipeline ─────────────────────────────────────────────────────────

export interface ItemOutcome {
  label: string;
  status:
    | "stored"
    | "proposed"
    | "degraded"
    | "dry-run"
    | "skipped"
    | "empty"
    /** The pod already holds this very file (`alreadyImported`): nothing to send. */
    | "already-imported"
    | "failed"
    /**
     * Background corpus job accepted, but not observed to finish inside this
     * invocation's wait window. Nothing was lost — the job keeps running on the
     * pod. Exit code stays 0 (see importExitCode): a still-running job is not a
     * degraded one.
     */
    | "queued";
  entities?: number;
  relations?: number;
  workspaceId?: string | null;
  projectId?: string | null;
  error?: string;
  /**
   * Why an item was NOT sent (too big for every door, a type the pod refuses,
   * a pod without the door it needs). Absent on a `skipped` the person chose
   * (declined at the prompt). See importExitCode.
   */
  skipReason?: string;
  /** The entity a store-first file became. */
  entityId?: string;
  /** Where an `already-imported` file already lives in the pod. */
  documentId?: string;
  /** The background job still running when this command stopped waiting. */
  jobId?: string;
  /**
   * Why the item degraded. Either a pod plumbing reason (`is_auth_error` |
   * `is_invalid_response` | `is_empty_result`) or an Intelligence Service
   * extraction reason (`vision_provider_not_configured`,
   * `pdf_scanned_needs_ocr`, `unsupported_type`, …) — the pod no longer
   * relabels the latter as the former. The human path prints this through
   * `degradedMessage()`; carrying the raw token here keeps `--json` machine
   * readable while the human line stays token-free.
   */
  degradedReason?: string;
  /**
   * What the pod said about the degraded read, in its own words (`podSaid`:
   * the extraction's warning), printed instead of a guessed cause.
   */
  degradedSaid?: string;
  /**
   * The pod kept the file itself though it could not read it (the intake's
   * `degradedSourceKept`): its line says "kept, not read", never "failed —
   * nothing was created" (finding 55b4b295).
   */
  degradedKept?: true;
  /** The extraction's kind on a degraded read ("image", "pdf"…), for its words. */
  degradedKind?: string;
  /**
   * What happened to the ORIGINAL file under `--keep-raw`. Absent when nothing
   * was kept. Never collapsed to a boolean: `denied` (policy said no) and
   * `failed` (storage broke) are different problems, and `proposed` means the
   * blob is still only a pending review.
   */
  sourceFile?: "stored" | "proposed" | "denied" | "failed";
  /**
   * Where a person reviews a `proposed` import (the pod's /open/<id> page).
   * Present when the import was filed and NOT applied — an agent credential
   * cannot approve, so its import stops at the proposal.
   */
  reviewUrl?: string;
  /** A re-import of the same folder: what changed since the last import. */
  reimport?: ReimportCounts;
  /** Present for the multi-file /import/* batch path. */
  batch?: {
    source: ImportSource;
    fileCount: number;
    /** The pod was asked to read the notes with the AI (`--no-ai`: false). */
    readWithAi?: boolean;
    proposalId?: string | null;
    sessionId?: string | null;
    analyze?: ImportAnalyzeResult;
    apply?: ImportApplyResult;
    /** Present for the background /import/enqueue-corpus path. */
    corpus?: {
      jobId: string | null;
      /** The run's session on the pod (enqueue-corpus `sessionId`); null on an older pod. */
      sessionId?: string | null;
      /** Where the person follows the run in pod admin; null without a session. */
      runUrl?: string | null;
      /** Last pg-boss state we observed, or "unknown" if we never got one. */
      state: string;
      /** True when the wait window elapsed with the job still running. */
      timedOut: boolean;
      waitedMs: number;
      itemCount: number;
      /**
       * File-level truth from the job's own output. `outcomeKnown: false` means
       * the pod did not report it (older pod, or job unfinished) — a script must
       * treat that as UNKNOWN, not as "0 failed".
       */
      outcomeKnown?: boolean;
      /** Nothing was read again: the same import already waits for review. */
      deduplicated?: true;
      filesProcessed?: number | null;
      filesFailed?: number | null;
      findings?: Array<{ id?: string; severity?: string; message?: string }>;
      proposalId?: string | null;
    };
  };
}

/**
 * Build the outcome for an item the IS structurer could not structure.
 *
 * Carries `degradedReason` so `--json` reports the same cause the human path
 * already prints via `degradedMessage()`. Without it a scripted import saw
 * `{"status":"degraded"}` with no way to tell an auth error from an empty
 * result — the reason existed on the wire and was dropped at this one seam.
 */
export function degradedOutcome(
  label: string,
  res: StructureResult,
  workspaceId: string | null,
  projectId: string | null
): ItemOutcome {
  return {
    label,
    status: "degraded",
    workspaceId,
    projectId,
    ...(res.degradedReason ? { degradedReason: res.degradedReason } : {}),
    ...(podSaid(res) ? { degradedSaid: podSaid(res) } : {}),
    ...(sourceKept(res) ? { degradedKept: true as const } : {}),
    ...(res.extraction?.kind ? { degradedKind: res.extraction.kind } : {}),
  };
}

/** The degraded line of an outcome: its reason, and what the pod said. */
function outcomeDegradedMessage(o: ItemOutcome): string {
  return degradedMessage({
    degraded: true,
    degradedReason: o.degradedReason,
    extraction: {
      kind: o.degradedKind ?? "file",
      extractor: "pod",
      ...(o.degradedSaid ? { warnings: [o.degradedSaid] } : {}),
    },
    ...(o.degradedKept ? { intake: { degradedSourceKept: true } } : {}),
  } as StructureResult);
}

/**
 * The exit code for a finished import run.
 *
 * A degraded item produced ZERO entities — the IS structurer was down and the
 * CLI deliberately created nothing. Exiting 0 on that told a scripted backfill
 * "success" while most of its input was silently lost, so `degraded` is a
 * non-zero outcome exactly like `failed` — unless the pod kept the file itself
 * (`degradedKept`): then only its reading was skipped and nothing was lost, so
 * it exits 0 (founder, round 19).
 *
 * Everything else stays 0, including a clean `--dry-run` (nothing was meant to
 * be written), a `skipped` item the user declined and an `empty` one (the
 * structurer ran fine and honestly found nothing to create).
 *
 * Scoped to `import` on purpose: this is `import`'s own final line, not a
 * shared helper, so no other command's exit semantics change.
 */
export function importExitCode(
  outcomes: Array<{ status: ItemOutcome["status"]; skipReason?: string; degradedKept?: true }>
): number {
  // A file the CLI could not send (`skipped` WITH a reason) was not imported:
  // non-zero like `failed`, so a script never reads it as done. A skip the
  // person chose at the prompt carries no reason and stays 0. A file the pod
  // kept as a file but could not read (`degradedKept`) is not a failure:
  // nothing was lost (founder, round 19).
  return outcomes.some(
    (o) =>
      o.status === "failed" ||
      (o.status === "degraded" && !o.degradedKept) ||
      (o.status === "skipped" && !!o.skipReason)
  )
    ? 1
    : 0;
}

/**
 * The `keepRaw` half of a `/capture/execute` body — `{}` unless `--keep-raw`
 * was passed for a FILE item.
 *
 * Three things it must get right, all of which the pod silently tolerates:
 *  • `content` MUST be base64. `fileToItem` reads text-like files as utf8, and
 *    the pod does `Buffer.from(content, "base64")` unconditionally — sending
 *    utf8 there stores a mangled blob with no error.
 *  • `extractedText` is echoed from the structure response so the stored
 *    document lands with a real v1 body. Skipping it leaves
 *    `document_versions.content` empty, which blinds the embedding worker, the
 *    retrieval body join and Typesense enrichment.
 *  • A URL item has no bytes to keep, so `keepRaw` is simply not sent — the pod
 *    would accept `keepRaw: true` with no file and do nothing.
 */
export function buildKeepRawPayload(
  opts: Pick<ImportOpts, "keepRaw">,
  item: ImportItem,
  structureRes: Pick<StructureResult, "extraction">
): Record<string, unknown> {
  if (!opts.keepRaw || item.kind !== "file") return {};
  const content =
    item.file.encoding === "base64"
      ? item.file.content
      : Buffer.from(item.file.content, "utf8").toString("base64");
  const extractedText = structureRes.extraction?.text;
  return {
    keepRaw: true,
    file: {
      content,
      mimeType: item.file.mimeType,
      filename: item.file.filename,
      ...(extractedText ? { extractedText } : {}),
      ...(structureRes.extraction?.textTruncated
        ? { extractedTextTruncated: true }
        : {}),
    },
  };
}

/**
 * One line describing what ACTUALLY happened to a kept original. The pod
 * reports four dispositions and they are not interchangeable: a
 * governance-parked attach is not a save, and a policy denial is not a storage
 * failure. Returns null when nothing was kept (so nothing is claimed).
 */
export function keepRawLine(res: ExecuteResult): string | null {
  const sf = res.sourceFile;
  if (!sf) return null;
  switch (sf.status) {
    case "stored":
      return "original kept and linked to the entity";
    case "proposed":
      return `original awaiting review${sf.reviewUrl ? ` — ${sf.reviewUrl}` : ""}`;
    case "denied":
      return `original NOT kept — policy declined it${sf.reason ? `: ${sf.reason}` : ""}`;
    case "failed":
      return "original NOT kept — the pod could not store it";
    default:
      return null;
  }
}

/** What the per-item capture door takes: a URL or a file read into memory. */
type CaptureItem = Exclude<ImportItem, { kind: "store-first" }>;

async function processItem(
  item: CaptureItem,
  opts: ImportOpts,
  cfg: HubConfig,
  userId: string,
  wsOverride: string | undefined,
  projOverride: string | undefined,
  sessionId: string | undefined,
  rl: readline.Interface | undefined,
  /**
   * An attachment the person already said yes to (asked ONCE for all of
   * them): no per-item prompt and no per-item table; the caller prints one
   * line per attachment.
   */
  attachment = false
): Promise<ItemOutcome> {
  const verbose = !opts.json && !attachment;
  // 1. Structure — workspace hint = pin (the file's --home-map space, else
  // --workspace) ?? the saved default space (the AI may still re-route). This
  // door has no per-item routing and fences a space-limited key on the space
  // it is sent, so the per-file path keeps the saved default as before.
  const structureBody: Record<string, unknown> = {
    userId,
    ...(wsOverride ?? cfg.workspaceId ? { workspaceId: wsOverride ?? cfg.workspaceId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
  if (item.kind === "url") structureBody.url = item.url;
  else structureBody.file = item.file;

  // Never send a body the pod refuses for its size (binaryLane already moved
  // big binaries off this door; this catches a big text file or a long id set).
  assertBodyFits(
    "/capture/structure",
    structureBody,
    "Split the file into smaller ones and import those."
  );

  // File extraction (PDF/audio/image) runs through the IS extractor and is slow —
  // give structure a generous timeout (capture's free-text path is fast).
  const structureRes = (await hubPost("/capture/structure", structureBody, cfg, 120_000)) as StructureResult;

  const wsTarget = wsOverride ?? structureRes.targetWorkspaceId ?? cfg.workspaceId ?? null;
  // What the receipt reports for the project: the user's pin, else the AI's
  // suggestion. Only the PIN is sent as `projectId` (see the execute body).
  const projTarget = projOverride ?? structureRes.targetProjectId ?? null;
  const proposals = structureRes.proposals ?? [];

  // Degraded: the IS structurer is down. Create nothing (same as `synap
  // capture` and the browser) — report it honestly instead of materializing the
  // raw stand-in and counting it as a successful import.
  if (isDegraded(structureRes)) {
    if (verbose) {
      log.heading(`▸ ${item.label}`);
      log.warn(`  ${degradedMessage(structureRes)}`);
    }
    return degradedOutcome(item.label, structureRes, wsTarget, projTarget);
  }

  if (verbose) {
    log.heading(`▸ ${item.label}`);
    renderProposals(structureRes);
    renderRouting(structureRes, wsOverride, projOverride);
  }

  if (proposals.length === 0) {
    return emptyStructureOutcome(item.label, structureRes, wsTarget, projTarget);
  }

  if (opts.dryRun) {
    return {
      label: item.label,
      status: "dry-run",
      entities: proposals.length,
      relations: (structureRes.relations ?? []).length,
      workspaceId: wsTarget,
      projectId: projTarget,
    };
  }

  // 2. Confirm (skipped with --yes, in --json mode, or for an attachment the
  //    person already said yes to).
  let confirmed = Boolean(opts.yes) || attachment;
  if (!confirmed && !opts.json && rl) {
    const answer = await rl.question(
      chalk.bold(`  Create ${proposals.length} entr${proposals.length !== 1 ? "ies" : "y"} from this item? [y/N] `)
    );
    confirmed = answer.trim().toLowerCase() === "y";
  }
  if (!confirmed) {
    if (!opts.json) log.dim("  Skipped.");
    return { label: item.label, status: "skipped", workspaceId: wsTarget, projectId: projTarget };
  }

  // 3. Execute — route to the resolved workspace/project.
  //    An explicit pin (the file's --home-map space, else --workspace) is sent
  //    as-is, no AI routing hints. Otherwise stop pre-resolving the target
  //    client-side — forward the ambient (saved default) workspace + the AI's
  //    routing signal and let the backend decide (auto = AI target wins over
  //    ambient when confidence is high enough AND the user is a member).
  //    The AI's advice goes through the ONE structure → execute mapper
  //    (`captureExecuteRoutingHints`, mirrored in capture-structure.ts) as
  //    ADVISORY hints. Project: only an explicit --project is a `projectId`
  //    pin; the AI's project pick is the advisory `aiProjectId` — promoting it
  //    to `projectId` linked it outright (widening cross-workspace access)
  //    before the user ever confirmed it.
  const executeBody: Record<string, unknown> = {
    userId,
    ...(wsOverride
      ? { workspaceId: wsOverride }
      : {
          ...(cfg.workspaceId ? { workspaceId: cfg.workspaceId } : {}),
          workspaceRouting: "auto",
          // Headless door: the structure step's PLACEMENT decides what is
          // pinned (the ONE derivation, shared with the pod's headless doors).
          // An AI suggestion stays a proposal (`workspaceChoice: "ignored"`).
          ...headlessPlacementFields(structureRes),
          ...workspaceRoutingHints(structureRes),
        }),
    ...(projOverride ? { projectId: projOverride } : projectRoutingHints(structureRes)),
    ...(sessionId ? { sessionId } : {}),
    entities: proposals,
    relations: structureRes.relations ?? [],
    // --keep-raw: preserve the ORIGINAL artifact, not just what the AI read out
    // of it. Without this the imported bytes are discarded, so the created
    // entity has no `documentId` and no source document at all.
    ...buildKeepRawPayload(opts, item, structureRes),
  };
  assertBodyFits(
    "/capture/execute",
    executeBody,
    opts.keepRaw
      ? "Nothing was created. Re-run without --keep-raw, or import this file on its own."
      : "Nothing was created. Import this file on its own."
  );
  const executeRes = (await hubPost("/capture/execute", executeBody, cfg, 60_000)) as ExecuteResult;

  // Report what the pod ACTUALLY returned. A workspace policy can queue the
  // write as a proposal instead of applying it — surface that honestly (real
  // proposal/review handle) rather than hardcoding "auto"/"created".
  const outcome = readCaptureExecute(executeRes);

  if (outcome.proposed) {
    if (verbose) {
      log.heading(`▸ ${item.label}`);
      log.info(`  Waiting for your review — nothing is created until it is approved.`);
      if (outcome.proposalId) log.dim(`    proposal: ${outcome.proposalId}`);
      if (outcome.reviewUrl) log.dim(`    review: ${outcome.reviewUrl}`);
    }
    return { label: item.label, status: "proposed", entities: 0, relations: 0, workspaceId: wsTarget, projectId: projTarget };
  }

  const entityCount = outcome.entitiesCreated;
  const relCount = outcome.relationsCreated;
  // Final resting workspace: the pre-execute target. The ladder NEVER moves a
  // capture on an AI guess (rung 5 proposes), so there is nothing to override
  // it with — a pending suggestion is reported separately, below.
  const finalWorkspaceId = wsTarget;

  if (verbose) {
    const report: LaneReport = {
      lane: "work",
      workspaceId: finalWorkspaceId ?? undefined,
      workspaceName: finalWorkspaceId ? await resolveWorkspaceName(finalWorkspaceId, cfg) : "pod-wide",
      governance: "auto",
    };
    log.success(`  ${entityCount} entit${entityCount !== 1 ? "ies" : "y"} created${relCount ? `, ${relCount} relation${relCount !== 1 ? "s" : ""}` : ""}`);
    if (outcome.entitiesLinked) {
      log.dim(`  ${outcome.entitiesLinked} linked to existing entit${outcome.entitiesLinked !== 1 ? "ies" : "y"}`);
    }
    // Only a --project pin is filed; the AI's pick is a suggestion to confirm.
    const projTag = projOverride
      ? ` [project ${projOverride.slice(0, 8)}]`
      : projTarget
        ? ` [project ${projTarget.slice(0, 8)} suggested]`
        : "";
    console.log("  " + formatLaneLine(report) + (projTag ? chalk.dim(projTag) : ""));
    const pending = formatPendingWorkspaceSwitch(outcome);
    if (pending) log.dim(`  ${pending}`);
    const kept = keepRawLine(executeRes);
    if (kept) log.dim(`  ${kept}`);
  }

  const keptStatus = executeRes.sourceFile?.status;

  return {
    label: item.label,
    status: "stored",
    entities: entityCount,
    relations: relCount,
    workspaceId: finalWorkspaceId,
    projectId: projTarget,
    // --json parity with the human line above: a scripted import must be able
    // to tell a kept original from a denied or failed one.
    ...(keptStatus ? { sourceFile: keptStatus } : {}),
  };
}

// ─── big binaries via the store-first door ────────────────────────────────────

/**
 * Store the binaries too big for the capture door as file entities (the
 * shared store-first door: presigned upload, one queued job). One outcome per
 * file. The file is kept; no text is extracted from it — said up front.
 */
async function processStoreFirstFiles(
  items: Array<ImportItem & { kind: "store-first" }>,
  opts: ImportOpts,
  cfg: HubConfig,
  wsOverride: string | undefined,
  rl: readline.Interface | undefined,
  /** The person already said yes (the one attachments question). */
  preconfirmed = false
): Promise<ItemOutcome[]> {
  const n = items.length;
  if (!opts.json) {
    log.heading(`▸ ${n} large file${n !== 1 ? "s" : ""} (over the ${formatBytes(POD_BODY_MAX_BYTES)} a file can be sent for reading)`);
    log.info(
      `  Each is kept whole as a file in your pod. ` +
        `Nothing is read from ${n !== 1 ? "them" : "it"}: ${n !== 1 ? "they are" : "it is"} too big to read.`
    );
    for (const it of items) log.dim(`    ${it.label} · ${formatBytes(it.file.size)}`);
  }
  if (opts.dryRun) {
    return items.map((it) => ({ label: it.label, status: "dry-run" as const, entities: 1, workspaceId: wsOverride ?? null }));
  }
  let confirmed = Boolean(opts.yes) || preconfirmed;
  if (!confirmed && !opts.json && rl) {
    const answer = await rl.question(chalk.bold(`  Bring in ${n} large file${n !== 1 ? "s" : ""}? [y/N] `));
    confirmed = answer.trim().toLowerCase() === "y";
  }
  if (!confirmed) {
    if (!opts.json) log.dim("  Skipped.");
    return items.map((it) => ({ label: it.label, status: "skipped" as const, workspaceId: wsOverride ?? null }));
  }

  // Only an explicit --workspace pins (as on every other door of this command).
  const results = await storeFilesFirst(
    items.map((it) => it.file),
    cfg,
    { json: opts.json, ...(wsOverride ? { workspaceId: wsOverride } : {}) }
  );
  return results.map((r): ItemOutcome => {
    const base = { label: r.label, workspaceId: wsOverride ?? null, projectId: null };
    switch (r.status) {
      case "stored":
        if (r.fileSkippedReason) {
          if (!opts.json) log.warn(`  ${r.label}: entity created, but the pod did not attach the file (${r.fileSkippedReason})`);
          return { ...base, status: "degraded", entities: 1, entityId: r.entityId, degradedReason: `file_not_attached:${r.fileSkippedReason}` };
        }
        if (!opts.json) log.success(`  ${r.label}: created as a file`);
        return { ...base, status: "stored", entities: 1, entityId: r.entityId };
      case "proposed": {
        const reviewUrl = r.proposalId ? proposalWebLink(cfg.podUrl, r.proposalId) : undefined;
        if (!opts.json) log.info(`  ${r.label}: waiting for your review${reviewUrl ? ` (${reviewUrl})` : ""}`);
        return { ...base, status: "proposed", entities: 0, ...(reviewUrl ? { reviewUrl } : {}) };
      }
      case "running":
        if (!opts.json) {
          log.info(`  ${r.label}: still being brought in on your pod — nothing is lost`);
          if (r.note) log.dim(`    ${r.note}`);
        }
        return { ...base, status: "queued", jobId: r.jobId };
      case "unavailable":
        if (!opts.json) log.warn(`  ${r.label}: skipped — ${r.reason}`);
        return { ...base, status: "skipped", skipReason: r.reason };
      case "failed":
        if (!opts.json) log.error(`  ${r.label}: ${r.error}`);
        return { ...base, status: "failed", error: r.error };
    }
  });
}

// ─── background corpus door (/import/enqueue-corpus + poll) ───────────────────

/** Wire shape from POST /import/enqueue-corpus (HTTP 202). */
interface EnqueueCorpusResult {
  queued?: boolean;
  jobId?: string | null;
  itemCount?: number;
  workspaceId?: string | null;
  /** The run's session (its room), minted before the job is queued. Absent on older pods. */
  sessionId?: string | null;
}

/**
 * The finished run's FILE-LEVEL outcome, as the pod stores it on the pg-boss job
 * (`output`) and returns it from GET /import/corpus-job/{jobId}.
 *
 * This is the only place a partially failed corpus import is visible. The pod
 * records `filesFailed` on the resulting import.graph proposal; before the pod
 * returned this object the CLI could not see it and printed `0 failed` for a run
 * that had dropped 2 of 3 files.
 */
export interface CorpusJobOutput {
  proposalId?: string | null;
  workspaceId?: string | null;
  filesProcessed?: number;
  filesFailed?: number;
  qualityScore?: number;
  findings?: Array<{ id?: string; severity?: string; message?: string }>;
  /** A re-run of a source root: what changed since the last import (see readReimport). */
  reimport?: Record<string, unknown>;
  /**
   * The run filed nothing because the same read already waits for review:
   * `proposalId` is that proposal, and no file was read again (so no counts).
   * Absent otherwise, and on an older pod (finding 55b4b295).
   */
  deduplicated?: true;
}

/** Wire shape from GET /import/corpus-job/{jobId}. */
interface CorpusJobStatus {
  jobId?: string;
  state?: string;
  createdOn?: string | null;
  /** When a worker picked the job up. Absent on older pods. */
  startedOn?: string | null;
  completedOn?: string | null;
  /**
   * While the job waits for a worker: for how long, and the pod's reason.
   * Absent on older pods (the CLI then counts from its own clock).
   */
  waiting?: { sinceSeconds?: number; reason?: string } | null;
  /**
   * Absent on a pod older than the worker that returns its result, and on any
   * unfinished job. Absence is UNKNOWN — never read it as "nothing failed".
   * On a failed job it is the pod's error (`{ message }`), read by
   * corpusFailureReason.
   */
  output?: CorpusJobOutput | null;
  /** The run's session (its pod-admin page). Absent on older pods. */
  sessionId?: string | null;
  /** How far the run is, as its session records it. Absent on older pods. */
  progress?: {
    state?: string;
    filesTotal?: number;
    filesProcessed?: number | null;
    filesFailed?: number | null;
  } | null;
}

/** What a completed corpus job actually did, once the wire value is judged. */
export type CorpusFileOutcome =
  | { known: false }
  | { known: true; filesProcessed: number | null; filesFailed: number }
  /** Nothing was read again: the same import already waits for review. */
  | { known: true; deduplicated: true; proposalId: string | null; filesProcessed: null; filesFailed: 0 };

/**
 * Judge a completed job's `output`.
 *
 * The ONE place absence is turned into `known: false`. A pod that predates the
 * result-carrying worker returns no output; so does a job whose handler reported
 * nothing. Neither is evidence that every file landed, so neither may collapse
 * into `filesFailed: 0`.
 */
export function readCorpusFileOutcome(
  output: CorpusJobOutput | null | undefined
): CorpusFileOutcome {
  // The pod's own word that the run read nothing because the same import
  // already waits: known, and nothing failed (finding 55b4b295).
  if (output?.deduplicated === true) {
    return {
      known: true,
      deduplicated: true,
      proposalId: output.proposalId ?? null,
      filesProcessed: null,
      filesFailed: 0,
    };
  }
  if (!output || typeof output.filesFailed !== "number") return { known: false };
  return {
    known: true,
    filesProcessed:
      typeof output.filesProcessed === "number" ? output.filesProcessed : null,
    filesFailed: output.filesFailed,
  };
}

/**
 * The outcome status a COMPLETED corpus job earns.
 *
 * The ONE decision point: files were dropped → `degraded`, which `importExitCode`
 * already treats as non-zero (no second exit-code path). An unknown outcome stays
 * `proposed` — the proposal genuinely exists — but the caller must print
 * CORPUS_OUTCOME_UNAVAILABLE so the unknown is never read as "0 failed".
 */
export function corpusCompletionOutcome(
  output: CorpusJobOutput | null | undefined
): { status: "proposed" | "degraded"; degradedReason?: string } {
  const outcome = readCorpusFileOutcome(output);
  if (outcome.known && outcome.filesFailed > 0) {
    return {
      status: "degraded",
      degradedReason: `corpus_files_failed:${outcome.filesFailed}`,
    };
  }
  return { status: "proposed" };
}

/** The message shown when the pod cannot tell us what happened per file. */
export const CORPUS_OUTCOME_UNAVAILABLE =
  "Your pod did not say how many files it read or how many failed. " +
  "This is NOT a confirmation that every file was brought in: check the run page before you approve.";

/**
 * What an unchanged re-run says: the pod kept the import already waiting
 * (finding 55b4b295). The link is the waiting proposal's page, else the run's
 * page, else the command that opens the proposal.
 */
export function corpusDeduplicatedLine(
  podUrl: string | null,
  proposalId: string | null | undefined,
  runUrl?: string | null
): string {
  const link =
    proposalId && podUrl
      ? proposalWebLink(podUrl, proposalId)
      : runUrl ?? (proposalId ? `synap open proposal ${proposalId}` : null);
  const lead = "Nothing changed since your last import: it is still waiting for your review";
  return link ? `${lead}: ${link}` : `${lead}.`;
}

/**
 * The `files:` line: what was brought in, read and failed, zero parts left out.
 * `itemCount` is what this run sent (unknown on the `--job-status` re-poll).
 */
export function corpusFilesLine(
  itemCount: number | undefined,
  filesProcessed: number | null | undefined,
  filesFailed: number | null | undefined
): string {
  const parts: string[] = [];
  if (typeof itemCount === "number") parts.push(`${itemCount} brought in`);
  if (typeof filesProcessed === "number" && filesProcessed > 0) parts.push(`${filesProcessed} read`);
  if (typeof filesFailed === "number" && filesFailed > 0) parts.push(`${filesFailed} failed`);
  return `files: ${parts.join(" · ") || "none read"}`;
}

/**
 * Human lines for a completed run's file-level outcome.
 *
 * Exported so the run summary, the `--job-status` re-poll and the tests all read
 * the SAME judgement — a second copy is how "0 failed" survived on one path.
 */
export function corpusOutcomeLines(
  output: CorpusJobOutput | null | undefined,
  itemCount?: number
): string[] {
  const outcome = readCorpusFileOutcome(output);
  if (!outcome.known) return [CORPUS_OUTCOME_UNAVAILABLE];
  if ("deduplicated" in outcome) return [corpusDeduplicatedLine(null, outcome.proposalId)];

  const lines = [corpusFilesLine(itemCount, outcome.filesProcessed, outcome.filesFailed)];
  if (outcome.filesFailed > 0) {
    const n = outcome.filesFailed;
    lines.push(
      `${n} file${n !== 1 ? "s" : ""} failed: nothing was made from ${n !== 1 ? "them" : "it"}. ` +
        `Re-import ${n !== 1 ? "them" : "it"} alone once the cause below is fixed.`
    );
  }
  for (const f of shownFindings(output?.findings ?? [])) {
    if (!f?.message) continue;
    lines.push(`[${(f.severity ?? "info").toUpperCase()}] ${f.message}`);
  }
  return lines;
}

/** What a re-import of the same folder found, as a person reads it. */
export interface ReimportCounts {
  /** Files that changed in the folder since the last import. */
  changed: number;
  /** Fields left as they are because they were edited in the pod too. */
  keptPodEdit: number;
  /** Imported before, absent from the folder now (never deleted). */
  missing: number;
  unchanged: number;
  /** Files seen for the first time in this folder's imports. */
  new: number;
  /** Files found at another path than last time (re-pointed, not duplicated). */
  moved: number;
  /** Imported before, deleted in the pod since: not re-created. */
  deletedInPod: number;
}

/**
 * The pod's re-import summary (`reimport` on the analyze answer and on the
 * finished run's output) as counts; null when the run was not a re-import.
 * The pod sends the summary on EVERY import of a folder: one in which no file
 * was imported before (nothing unchanged, changed, moved, missing or deleted)
 * is a first import, not a re-import.
 */
export function readReimport(raw: unknown): ReimportCounts | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const counts: ReimportCounts = {
    changed: n(r.changed),
    keptPodEdit: n(r.conflicts),
    missing: n(r.missing),
    unchanged: n(r.unchanged),
    new: n(r.new),
    moved: n(r.moved),
    deletedInPod: n(r.deletedInPod),
  };
  const seenBefore =
    counts.unchanged + counts.changed + counts.moved + counts.missing + counts.deletedInPod;
  if (seenBefore === 0 && counts.new > 0) return null;
  return counts;
}

/**
 * "re-import: 3 new · 12 changed · 2 kept your pod edit · 1 moved · 5 missing
 * from the folder · 1 deleted in your pod", zero parts left out.
 */
export function reimportLine(c: ReimportCounts): string {
  const parts: string[] = [];
  if (c.new > 0) parts.push(`${c.new} new`);
  if (c.changed > 0) parts.push(`${c.changed} changed`);
  if (c.keptPodEdit > 0) parts.push(`${c.keptPodEdit} kept your pod edit`);
  if (c.moved > 0) parts.push(`${c.moved} moved`);
  if (c.missing > 0) parts.push(`${c.missing} missing from the folder`);
  if (c.deletedInPod > 0) parts.push(`${c.deletedInPod} deleted in your pod (not re-created)`);
  return `re-import: ${parts.join(" · ") || "nothing changed since the last import"}`;
}

/**
 * What a person reads for a job state: "waiting for a worker", "reading",
 * "finished", "failed". Never the queue's own state word.
 */
export function corpusPhase(state: string | null | undefined): string | null {
  switch (state) {
    case "created":
    case "retry":
      return "waiting for a worker";
    case "active":
      return "reading";
    case "completed":
      return "finished";
    case "failed":
    case "cancelled":
    case "expired":
      return "failed";
    default:
      return null;
  }
}

/**
 * Why a run that did not finish failed, from what the pod recorded: the
 * error it stored on the job (`{ message }`), else what its state means.
 */
export function corpusFailureReason(state: string, output: unknown): string {
  if (typeof output === "string" && output.trim()) return output.trim();
  if (output && typeof output === "object") {
    const o = output as Record<string, unknown>;
    for (const key of ["message", "error", "reason"]) {
      const v = o[key];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (v && typeof v === "object" && typeof (v as { message?: unknown }).message === "string") {
        return String((v as { message: string }).message).trim();
      }
    }
  }
  if (state === "expired") return "it ran past the pod's time limit";
  if (state === "cancelled") return "it was cancelled";
  return "the pod did not say why";
}

/** pg-boss states that mean "this job is over and it did not succeed". */
const CORPUS_DEAD_STATES = new Set(["failed", "cancelled", "expired"]);

/**
 * Which batch door to use. The ONE place the threshold is applied — the human
 * message, the --json payload and the actual POST all read this.
 *
 * `--dry-run` always stays on `/import/analyze`: the corpus door has no preview
 * mode (`previewOnly` is an /import/analyze field), and enqueueing is itself a
 * durable write. A dry run that queued a background job would be a dry run that
 * writes — the exact thing the flag promises not to do.
 */
export function chooseBatchDoor(args: {
  fileCount: number;
  dryRun?: boolean;
}): "analyze" | "enqueue-corpus" {
  if (args.dryRun) return "analyze";
  return args.fileCount >= CORPUS_THRESHOLD ? "enqueue-corpus" : "analyze";
}

/**
 * How long to wait for a corpus job before handing the terminal back.
 *
 * Scaled from measured throughput (~45s/file) so a small corpus is not waited on
 * for an hour and a 257-file backfill is not abandoned after five minutes, then
 * clamped: never under 10 minutes, never over 2 hours. The ceiling is safe
 * precisely because expiry is not failure — see corpusTimeoutLines().
 */
export function corpusPollTimeoutMs(itemCount: number): number {
  const scaled = itemCount * CORPUS_MS_PER_ITEM;
  return Math.min(Math.max(scaled, CORPUS_MIN_WAIT_MS), CORPUS_MAX_WAIT_MS);
}

function humanDuration(ms: number): string {
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${Math.max(totalMin, 1)}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h${m}m` : `${h}h`;
}

/**
 * What we print when the wait window elapses.
 *
 * The import is STILL RUNNING on the pod and will still be filed for review.
 * Saying "failed" (or exiting non-zero) here would send a person to re-run a
 * 257-file import that is already half-done. So: say plainly that nothing was
 * lost, and give the exact command to check on it.
 */
export function corpusTimeoutLines(jobId: string, waitedMs: number): string[] {
  return [
    `Still running after ${humanDuration(waitedMs)} — this is not a failure.`,
    `The import keeps going on your pod after this command exits; nothing was lost and nothing is brought in twice.`,
    `Next: synap import --job-status ${jobId}`,
  ];
}

/**
 * The pod-admin page of an import run (its session): `<pod admin>/open/session/<id>`.
 * A pod whose admin origin cannot be derived gets the pod's own `/open/<id>`
 * bounce, which sends a signed-in person to the same page.
 */
export function runUrlFor(podUrl: string, sessionId: string): string {
  const admin = podAdminOrigin(podUrl);
  return admin
    ? `${admin}/open/session/${encodeURIComponent(sessionId)}`
    : podOpenUrl(podUrl, sessionId);
}

/** The first line of a background import, printed as it is sent. */
export function corpusSendLine(itemCount: number, source: ImportSource): string {
  const noun = source === "csv" ? "CSV file" : "note";
  return (
    `Sending ${itemCount} ${noun}${itemCount !== 1 ? "s" : ""} to your pod. ` +
    `The import runs there; you can close this terminal.`
  );
}

/** The lines printed right after the pod accepted the import: the run link FIRST. */
export function corpusRunLines(jobId: string, runUrl: string | null): string[] {
  return [
    ...(runUrl ? [`run: ${runUrl}`] : []),
    `Check on it later:  synap import --job-status ${jobId}`,
  ];
}

/**
 * The `Next:` of a finished import that waits for review, with the REAL
 * proposal id (never a `<id>` placeholder). With a run page, the review starts
 * there (its link is printed once, just above).
 */
export function corpusNextLines(
  podUrl: string,
  proposalId: string | null,
  runUrl: string | null
): string[] {
  if (proposalId) {
    return runUrl
      ? [`Next: review and approve it on the run page (or: synap open proposal ${proposalId})`]
      : [`Next: review and approve it: ${proposalWebLink(podUrl, proposalId)} (or: synap open proposal ${proposalId})`];
  }
  return [runUrl ? "Next: review it on the run page" : "Next: synap proposals list"];
}

/** How long a job may wait for a worker before the poller says so again. */
export const CORPUS_WAITING_NOTICE_MS = 2 * 60_000;

/** What the poller has already said, so it never says it twice. */
export interface CorpusPollMemory {
  /** The phase last printed (corpusPhase), null before the first. */
  lastPhase: string | null;
  /** The waiting reason already reported (one line per distinct reason). */
  waitingReason: string | null;
}

/**
 * The lines one poll adds: a phase change ("waiting for a worker", with the
 * pod's reason when it sends one; "reading"), and — while the run still waits
 * past CORPUS_WAITING_NOTICE_MS — ONE line per distinct reason. The wait is
 * the pod's own `waiting.sinceSeconds` when it sends it, else
 * `localElapsedMs` (time since the pod accepted the import). "finished" and
 * "failed" are said by the summary, never here. Pure, so the tests pin
 * exactly what a person sees.
 */
export function corpusPollLines(
  memory: CorpusPollMemory,
  status: CorpusJobStatus | null,
  localElapsedMs: number
): { lines: string[]; memory: CorpusPollMemory } {
  const phase = corpusPhase(status?.state);
  if (!phase || phase === "finished" || phase === "failed") return { lines: [], memory };
  const lines: string[] = [];
  const next = { ...memory };
  const waiting = phase === "waiting for a worker";
  const podReason = waiting ? status?.waiting?.reason?.trim() || null : null;
  if (phase !== memory.lastPhase) {
    lines.push(podReason ? `${phase}: ${podReason}` : phase);
    next.lastPhase = phase;
    if (podReason) next.waitingReason = podReason;
  }
  if (waiting) {
    const waitedMs =
      typeof status?.waiting?.sinceSeconds === "number"
        ? status.waiting.sinceSeconds * 1000
        : localElapsedMs;
    const reason = podReason ?? "the pod did not say why";
    if (waitedMs >= CORPUS_WAITING_NOTICE_MS && reason !== next.waitingReason) {
      lines.push(`still waiting for a worker after ${Math.floor(waitedMs / 60_000)} min: ${reason}`);
      next.waitingReason = reason;
    }
  }
  return { lines, memory: next };
}

/**
 * The periodic heartbeat: phase, files read so far when the pod reports
 * them, time so far and how long this terminal waits.
 */
export function corpusHeartbeatLine(
  phase: string,
  status: CorpusJobStatus | null,
  itemCount: number,
  elapsedMs: number,
  timeoutMs: number
): string {
  const read = status?.progress?.filesProcessed;
  const total = status?.progress?.filesTotal || itemCount;
  const progress = typeof read === "number" ? ` · ${read} of ${total} read` : "";
  return `… ${phase}${progress} · ${humanDuration(elapsedMs)} so far (this terminal waits up to ${humanDuration(timeoutMs)})`;
}

/** Poll a corpus job to completion. Returns the last observed status. */
/**
 * The pod's refusal to show a job (a 4xx body: `{ error }` and no `state`),
 * as its reason; null for a job answer. A refusal is not "still waiting".
 */
export function corpusPollRefusal(d: unknown): string | null {
  if (!d || typeof d !== "object") return null;
  const r = d as { state?: unknown; error?: unknown };
  if (typeof r.state === "string") return null;
  return typeof r.error === "string" && r.error ? r.error : null;
}

async function pollCorpusJob(
  jobId: string,
  cfg: HubConfig,
  userId: string,
  itemCount: number,
  quiet: boolean
): Promise<{ status: CorpusJobStatus | null; timedOut: boolean; waitedMs: number; unreadable?: string }> {
  const timeoutMs = corpusPollTimeoutMs(itemCount);
  const url = new URL(`${cfg.podUrl}/api/hub/import/corpus-job/${jobId}`);
  url.searchParams.set("userId", userId);

  // Unknown until the pod answers: never say "waiting for a worker" from a
  // poll that read nothing (a refused poll printed it for 10 minutes while the
  // run had finished in 30 s, dogfood 14 Dec 2026).
  let lastState = "unknown";
  // The pod refused to show this job (a 4xx with its reason): stop polling.
  let unreadable: string | undefined;
  // The last full answer: a failed job's reason is in its `output`.
  let lastStatus = null as CorpusJobStatus | null;
  let lastProgressAt = 0;
  let lastHeartbeat: string | null = null;
  let memory: CorpusPollMemory = { lastPhase: null, waitingReason: null };
  const startedAt = Date.now();

  try {
    // REUSE the shared approval poll — same create→poll shape as CP login and
    // agent-key approval. No second loop, no second backoff policy.
    const status = await pollForApproval<CorpusJobStatus>({
      url: url.toString(),
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      intervalMs: CORPUS_POLL_INTERVAL_MS,
      timeoutMs,
      readErrorBodies: true,
      transientStatuses: [408, 425, 429],
      isApproved: (d) => (d as CorpusJobStatus)?.state === "completed",
      isRejected: (d) => {
        const refusal = corpusPollRefusal(d);
        if (refusal) {
          unreadable = refusal;
          return true;
        }
        const state = String((d as CorpusJobStatus)?.state ?? "");
        // Record the terminal answer here too, not only in onTick: the rejected
        // path throws, and the catch below reports it. Reading it only from
        // onTick would report the state BEFORE the job failed, without its reason.
        if (state) {
          lastState = state;
          lastStatus = d as CorpusJobStatus;
        }
        return CORPUS_DEAD_STATES.has(state);
      },
      onApproved: (d) => d as CorpusJobStatus,
      rejectedError: "corpus import job did not complete",
      timeoutError: "__corpus_timeout__",
      onTick: ({ data, elapsedMs }) => {
        if (corpusPollRefusal(data)) return;
        const status = data as CorpusJobStatus | null;
        if (status?.state) {
          lastState = status.state;
          lastStatus = status;
        }
        if (quiet) return;
        const step = corpusPollLines(memory, status, elapsedMs);
        memory = step.memory;
        for (const line of step.lines) log.info(`  ${line}`);
        if (elapsedMs - lastProgressAt < CORPUS_PROGRESS_EVERY_MS) return;
        lastProgressAt = elapsedMs;
        const phase = corpusPhase(lastState);
        if (!phase || phase === "finished" || phase === "failed") return;
        const heartbeat = corpusHeartbeatLine(phase, status, itemCount, elapsedMs, timeoutMs);
        // Minutes round: two ticks can read the same — never print it twice.
        if (heartbeat === lastHeartbeat) return;
        lastHeartbeat = heartbeat;
        log.dim(heartbeat);
      },
    });
    return { status, timedOut: false, waitedMs: Date.now() - startedAt };
  } catch (e) {
    const waitedMs = Date.now() - startedAt;
    const seen: CorpusJobStatus = { ...(lastStatus ?? {}), jobId, state: lastState };
    if (unreadable) return { status: seen, timedOut: false, waitedMs, unreadable };
    if ((e as Error).message === "__corpus_timeout__") {
      return { status: seen, timedOut: true, waitedMs };
    }
    // Rejected: the job reached a terminal non-success state. Report the state
    // (and the output, which holds the reason) we actually saw.
    return { status: seen, timedOut: false, waitedMs };
  }
}

/**
 * Send a text corpus to the background import and wait for the worker.
 *
 * The door is ADDITIVE onto the same `ImportOrchestrator.analyzeLarge` that
 * `/import/analyze` reaches — chunking, cross-chunk dedup and the single
 * governed `import.graph` proposal all live server-side. This function only
 * posts, polls, and reports; the final summary (importSummaryLines) says how
 * it ended, once.
 */
async function processCorpusImport(
  mappedItems: BatchTextItem[],
  source: ImportSource,
  opts: ImportOpts,
  cfg: HubConfig,
  userId: string,
  workspaceId: string | undefined,
  projOverride: string | undefined,
  sessionId: string | undefined,
  sourceRootId: string | undefined,
  onAccepted: () => void
): Promise<ItemOutcome> {
  const label = `corpus:${source} (${mappedItems.length} files)`;
  const itemCount = mappedItems.length;

  // The enqueue payload the pod builds is {userId, workspaceId, source, items}
  // (hub-protocol/rest/capture.ts) — projectId and sessionId are accepted by the
  // schema and then DROPPED before the job. Warn rather than let a passed flag
  // vanish: on this path they genuinely do not apply.
  if (!opts.json && (projOverride || sessionId)) {
    const dropped = [projOverride ? "--project" : null, sessionId ? "--session" : null]
      .filter(Boolean)
      .join(" and ");
    log.warn(
      `  ${dropped} ${projOverride && sessionId ? "do" : "does"} not apply to an import this size ` +
        `(${CORPUS_THRESHOLD} or more notes). Set the project when you review it.`
    );
  }

  const corpusWithAi = batchReadsWithAi({ ai: opts.ai, source, fileCount: itemCount });
  const enqueueBody = {
    userId,
    source,
    items: wireItems(mappedItems),
    aiStructure: corpusWithAi,
    ...(corpusWithAi && opts.engine ? { engine: opts.engine } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(sourceRootId ? { sourceRootId } : {}),
  };
  // The whole corpus is ONE request: over the door's cap it is a 413 after the
  // upload. Refuse it here, before any byte is sent (the caller reports it).
  assertBodyFits(
    "/import/enqueue-corpus",
    enqueueBody,
    `Nothing was imported. The ${itemCount} text files travel as one request: ` +
      `import the folder in parts (e.g. one sub-folder per run) so each part stays under the cap.`,
    CORPUS_BODY_MAX_BYTES
  );

  if (!opts.json) log.info(corpusSendLine(itemCount, source));

  const enqueueRes = (await hubPost(
    "/import/enqueue-corpus",
    enqueueBody,
    cfg,
    60_000
  )) as EnqueueCorpusResult;
  // Now, not after the wait: the person may close the terminal during it.
  onAccepted();

  const jobId = enqueueRes.jobId ?? null;
  const finalWs = enqueueRes.workspaceId ?? workspaceId ?? null;
  const runSessionId = enqueueRes.sessionId ?? null;
  const runUrl = runSessionId ? runUrlFor(cfg.podUrl, runSessionId) : null;
  const corpusBase = { jobId, itemCount, waitedMs: 0, sessionId: runSessionId, runUrl };

  // pg-boss can accept a send and still return no id (dedup/throttle). We were
  // told "queued", so nothing failed — but we cannot poll a job we cannot name.
  if (!jobId) {
    if (!opts.json) {
      if (runUrl) log.info(`  run: ${runUrl}`);
      log.warn(
        "  Your pod accepted the import but gave no way to follow it from here. It is running; " +
          "when it finishes it waits for your review."
      );
    }
    return {
      label,
      status: "queued",
      workspaceId: finalWs,
      projectId: null,
      batch: {
        source,
        fileCount: itemCount,
        proposalId: null,
        sessionId: runSessionId,
        corpus: { ...corpusBase, state: "unknown", timedOut: false },
      },
    };
  }

  // The run link FIRST: it is where the person follows the import once the
  // terminal is closed.
  if (!opts.json) {
    for (const line of corpusRunLines(jobId, runUrl)) log.info(`  ${line}`);
  }

  const { status, timedOut, waitedMs, unreadable } = await pollCorpusJob(
    jobId,
    cfg,
    userId,
    itemCount,
    Boolean(opts.json)
  );
  if (unreadable) {
    if (!opts.json) {
      log.warn(`  Your pod does not show this run's progress to this key: ${unreadable}`);
      log.info(
        `  The import was accepted and runs on your pod; follow it on the run page${runUrl ? "" : " in pod admin"}.`
      );
    }
    return {
      label,
      status: "queued",
      workspaceId: finalWs,
      projectId: null,
      batch: {
        source,
        fileCount: itemCount,
        proposalId: null,
        sessionId: runSessionId,
        corpus: { jobId, itemCount, state: "unknown", timedOut: false, waitedMs, sessionId: runSessionId, runUrl },
      },
    };
  }
  const state = status?.state ?? "unknown";
  const corpus = { jobId, itemCount, state, timedOut, waitedMs, sessionId: runSessionId, runUrl };
  const batchMeta = {
    source,
    fileCount: itemCount,
    proposalId: null,
    sessionId: runSessionId,
    corpus,
  };

  if (timedOut) {
    return { label, status: "queued", workspaceId: finalWs, projectId: null, batch: batchMeta };
  }

  if (state !== "completed") {
    const reason = corpusFailureReason(state, status?.output);
    if (!opts.json) {
      log.error(`  The import failed on your pod: ${reason}. Nothing was created.`);
      log.hint("Fix the cause, then run the same import again.");
    }
    return {
      label,
      status: "failed",
      error: `the import failed on your pod: ${reason}`,
      workspaceId: finalWs,
      projectId: null,
      batch: batchMeta,
    };
  }

  // Completed. The result is a PENDING governed proposal — not stored entities.
  //
  // And "completed" is NOT "every file landed": the pod structures each file
  // separately and records `filesFailed` on the proposal. Read that number here
  // or the run reports success over an unknown amount of loss.
  const output = status?.output ?? null;
  const fileOutcome = readCorpusFileOutcome(output);
  const corpusFull = {
    ...corpus,
    outcomeKnown: fileOutcome.known,
    ...(fileOutcome.known && "deduplicated" in fileOutcome ? { deduplicated: true as const } : {}),
    filesProcessed: fileOutcome.known ? fileOutcome.filesProcessed : null,
    filesFailed: fileOutcome.known ? fileOutcome.filesFailed : null,
    ...(output?.findings ? { findings: output.findings } : {}),
    proposalId: output?.proposalId ?? null,
  };
  const fullBatchMeta = {
    ...batchMeta,
    proposalId: output?.proposalId ?? null,
    corpus: corpusFull,
  };

  // Files dropped → `degraded`, the existing non-zero outcome (importExitCode);
  // otherwise `proposed`, the same meaning the capture path already carries.
  // The judgement lives in corpusCompletionOutcome so the tests exercise the
  // real decision rather than a copy of it.
  const completion = corpusCompletionOutcome(output);
  const reimport = readReimport(output?.reimport);

  return {
    label,
    status: completion.status,
    ...(completion.degradedReason
      ? { degradedReason: completion.degradedReason }
      : {}),
    entities: 0,
    relations: 0,
    workspaceId: finalWs,
    projectId: null,
    ...(reimport ? { reimport } : {}),
    batch: fullBatchMeta,
  };
}

// ─── multi-file batch via /import/analyze + /import/apply ─────────────────────

async function processBatchImport(
  batchItems: BatchTextItem[],
  opts: ImportOpts,
  cfg: HubConfig,
  userId: string,
  wsOverride: string | undefined,
  projOverride: string | undefined,
  sessionId: string | undefined,
  rl: readline.Interface | undefined,
  homeMap: ResolvedHomeMapEntry[] = [],
  sourceRootId?: string,
  /** Called once the pod has accepted the import (never on a preview). */
  onAccepted: () => void = () => {}
): Promise<ItemOutcome> {
  // --home-map: each matching item carries its own space (`workspaceId`).
  const mappedItems = applyHomeMapToBatchItems(batchItems, homeMap);
  const homeMapPlaced = mappedItems.filter((m) => m.workspaceId).length;

  const source = sourceForBatchItems(mappedItems);
  const label = `batch:${source} (${mappedItems.length} files)`;
  // Only an explicit --workspace pins an import. The saved default space is
  // not a choice the person made for THIS import: sent as a pin it filed a
  // 2,827-entity, all pod-wide contacts import under "Brand" (live 0728053b,
  // 2026-10-22). Without a pin the pod places the graph by its kinds and
  // roles (one space when they all point at it, else pod-wide).
  const workspaceId = wsOverride;

  // Above CORPUS_THRESHOLD the synchronous door cannot finish inside the pod's
  // request timeout — hand the SAME mapped items (home-map already applied, caps
  // already enforced, source already resolved) to the background door instead.
  if (chooseBatchDoor({ fileCount: mappedItems.length, dryRun: opts.dryRun }) === "enqueue-corpus") {
    if (!opts.json && homeMapPlaced > 0) {
      log.dim(
        `  home-map: ${homeMapPlaced} file${homeMapPlaced !== 1 ? "s" : ""} sent with their space`
      );
    }
    return processCorpusImport(
      mappedItems,
      source,
      opts,
      cfg,
      userId,
      workspaceId,
      projOverride,
      sessionId,
      sourceRootId,
      onAccepted
    );
  }

  const withAi = batchReadsWithAi({
    ai: opts.ai,
    source,
    dryRun: opts.dryRun,
    fileCount: mappedItems.length,
  });
  const analyzeBody: Record<string, unknown> = {
    userId,
    source,
    items: wireItems(mappedItems),
    aiStructure: withAi,
    ...(withAi && opts.engine ? { engine: opts.engine } : {}),
    // --dry-run must not file a durable import.graph proposal (inbox spam).
    // Interactive / --yes still create a real proposal for HITL apply.
    ...(opts.dryRun ? { previewOnly: true } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(projOverride ? { projectId: projOverride } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sourceRootId ? { sourceRootId } : {}),
  };

  if (!opts.json) {
    log.info(`Reading ${mappedItems.length} ${source === "csv" ? "CSV file" : "note"}${mappedItems.length !== 1 ? "s" : ""}${withAi ? " with the AI" : ""}…`);
    if (!withAi && opts.dryRun && opts.ai !== false && source !== "csv") {
      log.dim(
        `  Preview without the AI: a preview reads at most ${DRY_RUN_AI_MAX_NOTES} notes with it. ` +
          `It shows the files, folders, tags, links and spaces; the import itself reads every note with the AI, ` +
          `and nothing is written before you review it.`
      );
    }
    if (homeMapPlaced > 0) {
      log.dim(
        `  home-map: ${homeMapPlaced} file${homeMapPlaced !== 1 ? "s" : ""} sent with their space`
      );
    }
  }

  assertBodyFits(
    "/import/analyze",
    analyzeBody,
    "Nothing was imported. Import these files one at a time, or split the largest."
  );
  const analyzeRes = (await hubPost(
    "/import/analyze",
    analyzeBody,
    cfg,
    IMPORT_ANALYZE_TIMEOUT_MS
  )) as ImportAnalyzeResult;

  const ops = analyzeRes.operations ?? [];
  // The pod names the units model in its quality counts only when that engine
  // ran. No counts (or nothing drawn) tells nothing, so nothing is said.
  const counts = analyzeRes.quality?.counts;
  if (withAi && opts.engine === "units" && ops.length > 0 && counts && !("unitsModel" in counts)) {
    console.error(
      chalk.yellow("--engine units: the pod's answer shows no units run; this pod may not support it.")
    );
  }
  const reimport = readReimport(analyzeRes.reimport);
  const reimportField = reimport ? { reimport } : {};
  const batchMeta = {
    source,
    fileCount: mappedItems.length,
    readWithAi: withAi,
    proposalId: analyzeRes.proposalId ?? null,
    sessionId: analyzeRes.sessionId ?? sessionId ?? null,
    analyze: analyzeRes,
  };

  if (!opts.json) {
    renderBatchAnalyze(analyzeRes, mappedItems.length, source);
  }

  if (ops.length === 0) {
    // An unchanged re-import: the pod knows this folder under this id.
    if (reimport && !opts.dryRun) onAccepted();
    return {
      label,
      status: "empty",
      workspaceId: analyzeRes.workspaceId ?? workspaceId ?? null,
      projectId: projOverride ?? null,
      ...reimportField,
      batch: batchMeta,
    };
  }

  // Dry-run (or --json without --yes): analyze only — no apply.
  if (opts.dryRun) {
    return {
      label,
      status: "dry-run",
      entities: ops.filter((o) => (o as { op?: string }).op === "create_entity").length || ops.length,
      relations: ops.filter((o) => (o as { op?: string }).op === "create_relation").length,
      workspaceId: analyzeRes.workspaceId ?? workspaceId ?? null,
      projectId: projOverride ?? null,
      ...reimportField,
      batch: batchMeta,
    };
  }

  // Human apply default: confirm y/N unless --yes.
  // --json without --yes skips apply (same as per-item capture path).
  let confirmed = Boolean(opts.yes);
  if (!confirmed && !opts.json && rl) {
    const answer = await rl.question(
      chalk.bold(
        `  Apply this import (${ops.length} operation${ops.length !== 1 ? "s" : ""})? [y/N] `
      )
    );
    confirmed = answer.trim().toLowerCase() === "y";
  }
  if (!confirmed) {
    if (!opts.json) log.dim("  Skipped.");
    return {
      label,
      status: "skipped",
      workspaceId: analyzeRes.workspaceId ?? workspaceId ?? null,
      projectId: projOverride ?? null,
      batch: batchMeta,
    };
  }

  // Applying a NAMED import proposal is approving it, and approval is the
  // human step: the pod refuses an agent credential (HTTP 403, correct
  // governance). So an agent's import ends at the proposal — reported as
  // `proposed` with the review link, never as `failed`. `/users/me` `isAgent`
  // is the pod's own answer; when it is unknown the apply runs and a 403
  // agent refusal is read the same way.
  const filedProposalId = analyzeRes.proposalId ?? null;
  if (filedProposalId && (await callerIsAgent(cfg))) {
    onAccepted();
    return proposedForReview(label, filedProposalId, cfg, opts, {
      workspaceId: analyzeRes.workspaceId ?? workspaceId ?? null,
      projectId: projOverride ?? null,
      ...reimportField,
      batch: batchMeta,
    });
  }

  const applySessionId = analyzeRes.sessionId ?? sessionId;
  // Prefer analyze-resolved placement so apply lands where the proposal was filed.
  const applyWorkspaceId =
    analyzeRes.workspaceId ?? workspaceId ?? undefined;
  const applyBody: Record<string, unknown> = {
    userId,
    source,
    operations: ops,
    ...(applyWorkspaceId ? { workspaceId: applyWorkspaceId } : {}),
    ...(projOverride ? { projectId: projOverride } : {}),
    ...(applySessionId ? { sessionId: applySessionId } : {}),
    // Client-stable idempotency namespace (U1): analyze proposalId.
    ...(analyzeRes.proposalId
      ? {
          idempotencyKey: analyzeRes.proposalId,
          proposalId: analyzeRes.proposalId,
        }
      : {}),
  };

  let applyRes: ImportApplyResult;
  try {
    applyRes = (await hubPost(
      "/import/apply",
      applyBody,
      cfg,
      IMPORT_APPLY_TIMEOUT_MS
    )) as ImportApplyResult;
  } catch (e) {
    if (filedProposalId && isAgentReviewRejection(e)) {
      onAccepted();
      return proposedForReview(label, filedProposalId, cfg, opts, {
        workspaceId: analyzeRes.workspaceId ?? workspaceId ?? null,
        projectId: projOverride ?? null,
        ...reimportField,
        batch: batchMeta,
      });
    }
    throw e;
  }

  onAccepted();
  const created = applyRes.created ?? 0;
  const linked = applyRes.linked ?? 0;
  const finalWs = applyRes.workspaceId ?? analyzeRes.workspaceId ?? workspaceId ?? null;

  if (!opts.json) {
    log.success(
      `  ${created} entit${created !== 1 ? "ies" : "y"} created` +
        (linked ? `, ${linked} linked` : "")
    );
    if (finalWs) {
      const report: LaneReport = {
        lane: "work",
        workspaceId: finalWs,
        workspaceName: await resolveWorkspaceName(finalWs, cfg),
        governance: "auto",
      };
      console.log(
        "  " +
          formatLaneLine(report) +
          (projOverride ? chalk.dim(` [project ${projOverride.slice(0, 8)}]`) : "")
      );
    }
    if (applySessionId) log.dim(`  session: ${applySessionId}`);
  }

  return {
    label,
    status: "stored",
    entities: created,
    relations: linked,
    workspaceId: finalWs,
    projectId: projOverride ?? null,
    ...reimportField,
    batch: { ...batchMeta, apply: applyRes },
  };
}

/**
 * Is the calling credential an agent? The pod's own `/users/me` `isAgent`.
 * Unknown (older pod, network) is `false`: the apply then runs and the pod's
 * 403 agent refusal is translated after the fact — never a guess that blocks
 * a human.
 */
async function callerIsAgent(cfg: HubConfig): Promise<boolean> {
  try {
    return (await fetchEffectiveIdentity(cfg)).isAgent === true;
  } catch {
    return false;
  }
}

/** The import was filed for review and not applied: say so, with the door. */
function proposedForReview(
  label: string,
  proposalId: string,
  cfg: HubConfig,
  opts: ImportOpts,
  rest: Pick<ItemOutcome, "workspaceId" | "projectId" | "batch" | "reimport">
): ItemOutcome {
  const reviewUrl = proposalWebLink(cfg.podUrl, proposalId);
  if (!opts.json) {
    log.info("  Waiting for your review — nothing is created until a person approves it.");
    log.dim(`    proposal: ${proposalId}`);
    log.dim(`    review: ${reviewUrl}`);
    log.dim(`    or run: synap open proposal ${proposalId}`);
  }
  return {
    label,
    status: "proposed",
    entities: 0,
    relations: 0,
    reviewUrl,
    ...rest,
  };
}

// ─── `synap import --job-status <jobId>` ──────────────────────────────────────

/**
 * Re-poll a corpus job started by an earlier `synap import`.
 *
 * This is the command `corpusTimeoutLines()` tells the user to run, so it has to
 * exist: a timeout message naming a command that does not resolve is worse than
 * no message. One GET, no waiting — it reports the current state and exits.
 */
/**
 * `--job-status <id>` with no need to say which kind of import it was. Two job
 * stores exist (a corpus import, and a Superwhisper bulk upload); a job this
 * computer's Superwhisper ledger knows is read there, any other id is a corpus
 * job. `--source superwhisper` still forces the first, for a job started from
 * another computer.
 */
export async function importJobStatusAnySource(jobId: string, opts: ImportOpts): Promise<void> {
  const sw = await import("../lib/superwhisper-import.js");
  if (opts.source === "superwhisper" || sw.isPendingSuperwhisperJob(jobId)) {
    await sw.importSuperwhisperJobStatus(jobId, opts);
    return;
  }
  await importJobStatus(jobId, opts);
}

export async function importJobStatus(
  jobId: string,
  opts: ImportOpts
): Promise<void> {
  try {
    if (!UUID_RE.test(jobId)) {
      console.error(chalk.red(`'${jobId}' is not an import id — pass the id \`synap import\` printed in its "Check on it later" line.`));
      process.exit(1);
    }
    const cfg = await resolveHubConfig(opts);
    const userId = await resolveUserId(cfg);
    const res = (await hubGet(
      `/import/corpus-job/${jobId}`,
      { userId },
      cfg
    )) as CorpusJobStatus;
    const state = res.state ?? "unknown";

    const output = res.output ?? null;
    const fileOutcome = readCorpusFileOutcome(output);
    const lostFiles = fileOutcome.known && fileOutcome.filesFailed > 0;

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            jobId,
            state,
            createdOn: res.createdOn ?? null,
            startedOn: res.startedOn ?? null,
            completedOn: res.completedOn ?? null,
            waiting: res.waiting ?? null,
            // Same UNKNOWN-vs-zero distinction the run path makes.
            outcomeKnown: state === "completed" ? fileOutcome.known : false,
            ...(fileOutcome.known && "deduplicated" in fileOutcome ? { deduplicated: true } : {}),
            filesProcessed: fileOutcome.known ? fileOutcome.filesProcessed : null,
            filesFailed: fileOutcome.known ? fileOutcome.filesFailed : null,
            ...(output?.findings ? { findings: output.findings } : {}),
            proposalId: output?.proposalId ?? null,
          },
          null,
          2
        )
      );
      if (state === "completed" && lostFiles) process.exit(1);
      return;
    }

    const runUrl = res.sessionId ? runUrlFor(cfg.podUrl, res.sessionId) : null;
    const phase = corpusPhase(state) ?? "not known yet";
    const waitingNow = state === "created" || state === "retry";
    log.heading(`Import ${jobId}`);
    // A waiting run says its phase with the pod's reason, below.
    if (!waitingNow) log.info(`  ${phase}`);
    if (runUrl) log.info(`  run: ${runUrl}`);
    if (res.createdOn) log.dim(`  sent:     ${res.createdOn}`);
    if (res.startedOn) log.dim(`  started:  ${res.startedOn}`);
    if (res.completedOn) log.dim(`  finished: ${res.completedOn}`);
    if (waitingNow) {
      // One read: the pod's own wait when it sends it, else the age of the job.
      const waitedSec =
        res.waiting?.sinceSeconds ??
        (res.createdOn ? (Date.now() - Date.parse(res.createdOn)) / 1000 : NaN);
      const { lines } = corpusPollLines(
        { lastPhase: null, waitingReason: null },
        res,
        Number.isFinite(waitedSec) ? waitedSec * 1000 : 0
      );
      for (const line of lines) log.info(`  ${line}`);
    }
    if (state === "active" && typeof res.progress?.filesProcessed === "number") {
      log.info(`  ${res.progress.filesProcessed} of ${res.progress.filesTotal ?? "?"} read so far`);
    }

    if (state === "completed") {
      const deduplicated = fileOutcome.known && "deduplicated" in fileOutcome;
      if (lostFiles) log.warn("  Some files failed. The rest is waiting for your review.");
      else if (deduplicated) log.success(`  ${corpusDeduplicatedLine(cfg.podUrl, output?.proposalId, runUrl)}`);
      else log.success("  Waiting for your review.");
      // A deduplicated run's one line is the success line above.
      for (const line of deduplicated ? [] : corpusOutcomeLines(output)) {
        if (fileOutcome.known && !lostFiles) log.dim(`  ${line}`);
        else log.warn(`  ${line}`);
      }
      const reimport = readReimport(output?.reimport);
      if (reimport) log.info(`  ${reimportLine(reimport)}`);
      for (const line of corpusNextLines(cfg.podUrl, output?.proposalId ?? null, runUrl)) log.info(`  ${line}`);
      // A run that lost files is not a success on the re-poll path either.
      if (lostFiles) process.exit(1);
      return;
    }
    if (CORPUS_DEAD_STATES.has(state)) {
      log.error(`  The import failed on your pod: ${corpusFailureReason(state, res.output)}. Nothing was created.`);
      process.exit(1);
    }
    log.info("  Still running — nothing was lost. Run this command again later.");
  } catch (e) {
    renderHubError(e);
    process.exit(1);
  }
}

/**
 * A structure answer with nothing to propose: the file is already in the pod
 * (`alreadyImported`, the same bytes imported before), or it was read and
 * holds nothing to create. Two different facts, never one "nothing to create".
 */
export function emptyStructureOutcome(
  label: string,
  res: Pick<StructureResult, "alreadyImported">,
  workspaceId: string | null,
  projectId: string | null
): ItemOutcome {
  const known = res.alreadyImported;
  return {
    label,
    status: known ? "already-imported" : "empty",
    workspaceId,
    projectId,
    ...(known?.documentId ? { documentId: known.documentId } : {}),
  };
}

/** One line per attachment once it ran (attachments run without a table each). */
export function attachmentLine(o: ItemOutcome): string | null {
  switch (o.status) {
    case "stored":
      return `${o.label}: ${o.entities ?? 0} created`;
    case "proposed":
      return `${o.label}: waiting for your review`;
    case "empty":
      return `${o.label}: read, nothing to create`;
    case "already-imported":
      return `${o.label}: already in your pod`;
    case "dry-run":
      return `${o.label}: would create ${o.entities ?? 0} (dry run)`;
    case "degraded":
      // A kept file's line says what was kept first; never "failed".
      return o.degradedKept
        ? `${o.label}: ${outcomeDegradedMessage(o)}`
        : `${o.label}: failed — ${outcomeDegradedMessage(o)}`;
    default:
      // skipped / failed already said their line where they happened.
      return null;
  }
}

// ─── the final summary ──────────────────────────────────────────────────────────

/** Rows of a list (skipped, failed) the summary shows before "+N more". */
export const SUMMARY_LIST_CAP = 10;

export interface SummaryLine {
  level: "info" | "warn" | "dim";
  text: string;
}

/** A person's name for an outcome: a batch is "the import of N notes", never its machine label. */
function displayLabel(o: ItemOutcome): string {
  if (o.batch) {
    const noun = o.batch.source === "csv" ? "CSV file" : "note";
    return `the import of ${o.batch.fileCount} ${noun}${o.batch.fileCount !== 1 ? "s" : ""}`;
  }
  return o.label;
}

function cappedList(rows: string[]): string[] {
  if (rows.length <= SUMMARY_LIST_CAP) return rows;
  return [
    ...rows.slice(0, SUMMARY_LIST_CAP),
    `+${rows.length - SUMMARY_LIST_CAP} more (run with --json for the full list)`,
  ];
}

/**
 * The run's ONE summary: what was brought in, read, waits for your review,
 * was created, skipped or failed (zero parts left out); the `files:` and
 * `run:` lines once; a re-import's changes; and a `Next:` with the real id.
 * Pure, so the tests pin exactly what a person reads.
 */
export function importSummaryLines(
  outcomes: ItemOutcome[],
  ctx: { podUrl: string; sourceRootId?: string; idKept?: boolean; attachmentsDeclined?: number }
): SummaryLine[] {
  const lines: SummaryLine[] = [];
  const info = (text: string) => lines.push({ level: "info", text });
  const warn = (text: string) => lines.push({ level: "warn", text });
  const dim = (text: string) => lines.push({ level: "dim", text });

  if (ctx.sourceRootId) {
    info(`source id: ${ctx.sourceRootId}`);
    dim(
      `A re-run with the same id updates the same entries. ` +
        (ctx.idKept
          ? `The id is kept in ${SOURCE_ID_FILE.join("/")} inside the folder, so moving or copying the folder keeps it.`
          : `If you move or rename the folder, pass --source-id ${ctx.sourceRootId} to keep them.`)
    );
  }

  const corpusOutcome = outcomes.find((o) => o.batch?.corpus);
  const corpus = corpusOutcome?.batch?.corpus;
  const corpusLost = (corpus?.filesFailed ?? 0) > 0;

  // files: — the background import's file-level truth, once (a failed run
  // brought nothing in: its reason is in the failed list below).
  if (corpus && !CORPUS_DEAD_STATES.has(corpus.state)) {
    const line = corpusFilesLine(corpus.itemCount, corpus.filesProcessed, corpus.filesFailed);
    if (corpusLost) warn(line);
    else info(line);
    if (corpus.state === "completed" && corpus.deduplicated) {
      info(corpusDeduplicatedLine(ctx.podUrl, corpus.proposalId, corpus.runUrl));
    }
    else if (corpus.state === "completed" && !corpus.outcomeKnown) warn(CORPUS_OUTCOME_UNAVAILABLE);
    // What the pod named but did not lose (empty files, notes read without
    // the AI): said even on a clean run, so "66 brought in · 62 read" has
    // its 4 (dogfood S2, 15 Dec 2026).
    if (!corpusLost) {
      const warnings = (corpus.findings ?? []).filter((f) => f?.severity === "warn");
      for (const f of shownFindings(warnings)) {
        if (f.message) warn(f.message);
      }
    }
    if (corpusLost) {
      for (const l of corpusOutcomeLines(
        { filesProcessed: corpus.filesProcessed ?? undefined, filesFailed: corpus.filesFailed ?? 0, findings: corpus.findings },
        corpus.itemCount
      ).slice(1)) {
        warn(l);
      }
    }
  }

  // The status line, in the shared words, zero parts left out. A background
  // import that lost files still waits for review (its files line says what
  // failed); a per-file item that could not be read is "failed".
  const count = (pred: (o: ItemOutcome) => boolean) => outcomes.filter(pred).length;
  // A file the pod kept but could not read is not "failed": it is counted
  // and listed as kept (finding be596c79).
  const isKeptUnread = (o: ItemOutcome) => o.status === "degraded" && !!o.degradedKept && !o.batch?.corpus;
  const isFailed = (o: ItemOutcome) =>
    o.status === "failed" || (o.status === "degraded" && !o.batch?.corpus && !o.degradedKept);
  const waiting = count((o) => o.status === "proposed" || (o.status === "degraded" && !!o.batch?.corpus));
  const created = outcomes
    .filter((o) => o.status === "stored")
    .reduce((n, o) => n + (o.entities ?? 0), 0);
  const parts: string[] = [];
  if (waiting) parts.push(`${waiting} waiting for your review`);
  if (created) parts.push(`${created} created`);
  const queued = count((o) => o.status === "queued");
  if (queued) parts.push(`${queued} still running on your pod`);
  // Files, not outcomes: a batch outcome stands for every file it read.
  const previewed = outcomes
    .filter((o) => o.status === "dry-run")
    .reduce((n, o) => n + (o.batch?.fileCount ?? 1), 0);
  if (previewed) parts.push(`${previewed} file${previewed !== 1 ? "s" : ""} previewed (dry run, nothing written)`);
  const empty = count((o) => o.status === "empty");
  if (empty) parts.push(`${empty} read, nothing to create`);
  const already = count((o) => o.status === "already-imported");
  if (already) parts.push(`${already} already in your pod`);
  const skipped = count((o) => o.status === "skipped");
  if (skipped) parts.push(`${skipped} skipped`);
  const keptUnread = outcomes.filter(isKeptUnread);
  if (keptUnread.length) parts.push(`${keptUnread.length} kept as a file, not read`);
  const failed = outcomes.filter(isFailed);
  if (failed.length) parts.push(`${failed.length} failed`);
  if (parts.length) info(parts.join(" · "));

  for (const o of outcomes) {
    if (o.reimport) info(reimportLine(o.reimport));
  }
  if (ctx.attachmentsDeclined) {
    const n = ctx.attachmentsDeclined;
    dim(`${n} attachment${n !== 1 ? "s" : ""} not imported (you said no; --yes imports them)`);
  }

  const skippedRows = outcomes
    .filter((o) => o.status === "skipped" && o.skipReason)
    .map((o) => `– ${displayLabel(o)}: skipped — ${o.skipReason}`);
  for (const row of cappedList(skippedRows)) dim(row);
  const failedRows = failed.map(
    (o) =>
      `✗ ${displayLabel(o)}: ${
        o.error ??
        (o.degradedReason ? outcomeDegradedMessage(o) : "unknown error")
      }`
  );
  for (const row of cappedList(failedRows)) dim(row);
  const keptRows = keptUnread.map((o) => `– ${displayLabel(o)}: ${outcomeDegradedMessage(o)}`);
  for (const row of cappedList(keptRows)) dim(row);

  // run: — once. The background run's page, else the import session of a
  // synchronous batch.
  const batchSession = outcomes.find((o) => o.batch?.analyze?.sessionId)?.batch?.analyze?.sessionId;
  const runUrl =
    corpus?.runUrl ?? (typeof batchSession === "string" ? runUrlFor(ctx.podUrl, batchSession) : null);
  if (runUrl) info(`run: ${runUrl}`);

  if (corpus && corpus.jobId) {
    if (corpus.timedOut) {
      for (const l of corpusTimeoutLines(corpus.jobId, corpus.waitedMs)) info(l);
    } else if (corpus.state === "completed") {
      for (const l of corpusNextLines(ctx.podUrl, corpus.proposalId ?? null, runUrl)) info(l);
    }
  }
  return lines;
}

// ─── command entrypoint ─────────────────────────────────────────────────────────

export async function importData(inputs: string[], opts: ImportOpts): Promise<void> {
  try {
    if (!inputs || inputs.length === 0) {
      console.error(chalk.red("Nothing to import. Pass one or more files, folders, or URLs."));
      console.error(chalk.dim("  e.g. synap import ./notes.md ./docs/ https://example.com/article"));
      console.error(
        chalk.dim(
          "  e.g. synap import ~/Documents/superwhisper/recordings        (voice notes are recognised on their own)"
        )
      );
      process.exit(1);
    }
    if (opts.engine !== undefined) {
      try {
        validateEngine(opts.engine);
      } catch (e) {
        console.error(chalk.red((e as Error).message));
        process.exit(1);
      }
      if (opts.ai === false) sayEngineIgnored("with --no-ai nothing is drawn out of the notes.");
    }

    // No --source: a folder in the Superwhisper layout is imported as one, so the
    // person does not need to know the adapter exists. Say so, and how to opt out.
    if (!opts.source) {
      const { looksLikeSuperwhisper } = await import("../lib/superwhisper-import.js");
      if (looksLikeSuperwhisper(inputs)) {
        opts = { ...opts, source: "superwhisper" };
        log.info("These are Superwhisper recordings: importing them as pod-wide notes, with their audio.");
        log.dim("Add --no-with-audio to keep the transcripts only.");
      }
    }

    // Superwhisper store-first: pair meta+wav → pod-wide notes (no AI structure on audio).
    if (
      opts.source === "superwhisper" ||
      (opts.storeFirst && opts.source === "superwhisper")
    ) {
      if (opts.engine !== undefined && opts.ai !== false) {
        sayEngineIgnored("recordings are stored as notes, without the AI drawing records.");
      }
      const { importSuperwhisperStoreFirst } = await import(
        "../lib/superwhisper-import.js"
      );
      await importSuperwhisperStoreFirst(inputs, {
        dryRun: opts.dryRun,
        yes: opts.yes,
        json: opts.json,
        withAudio: opts.withAudio,
        limit: opts.limit,
        concurrency: opts.concurrency,
        resume: opts.resume,
        podUrl: opts.podUrl,
        apiKey: opts.apiKey,
      });
      return;
    }
    if (opts.storeFirst && opts.source && opts.source !== "superwhisper") {
      console.error(
        chalk.red(
          `--store-first is only implemented for --source superwhisper (got ${opts.source})`
        )
      );
      process.exit(1);
    }

    let sourceRootId: string | undefined;
    // A folder or id file that cannot be read or written is said, never swallowed.
    const sayIdProblem = (message: string) => {
      if (!opts.json) log.warn(message);
      else console.error(message);
    };
    try {
      sourceRootId = resolveSourceRootId(inputs, opts.sourceId, sayIdProblem);
    } catch (e) {
      console.error(chalk.red((e as Error).message));
      process.exit(1);
    }

    const cfg = await resolveHubConfig(opts);
    const userId = await resolveUserId(cfg);

    // Resolve routing overrides (id or name) up front so a bad value fails fast.
    const wsOverride = opts.workspace ? await resolveWorkspaceArg(opts.workspace, cfg) : undefined;
    const projOverride = opts.project ? await resolveProjectArg(opts.project, cfg) : undefined;
    const sessionId = opts.session ? resolveActiveSessionId(cfg.podUrl) : undefined;

    // Optional multi-home path map (no product defaults — user pairs only).
    let homeMap: ResolvedHomeMapEntry[] = [];
    if (opts.homeMap) {
      homeMap = await resolveHomeMap(parseHomeMap(opts.homeMap), cfg);
    }

    const { items, failures, skipped: notSent, truncated: dirTruncated } = expandInputs(inputs);
    let truncated = dirTruncated;

    if (dirTruncated && !opts.json) {
      log.warn(
        `A folder holds more than ${DIR_FILE_CAP} files — only the first ${DIR_FILE_CAP} were taken. ` +
          `Import it in parts (one sub-folder per run).`
      );
    }

    if (items.length === 0) {
      const skipped = notSent.map((s) => ({ label: s.label, status: "skipped" as const, skipReason: s.reason }));
      if (opts.json) {
        console.log(JSON.stringify({ imported: skipped, failures, truncated }, null, 2));
      } else {
        log.warn("Nothing to import here.");
        for (const f of failures) log.dim(`  ✗ ${f.label}: ${f.error}`);
        for (const s of notSent) log.dim(`  – ${s.label}: skipped — ${s.reason}`);
      }
      process.exit(failures.length > 0 || notSent.length > 0 ? 1 : 0);
    }

    // Partition: N≥2 batch-eligible text → /import/*; rest → per-item capture.
    // Single text file stays on capture structure/execute (same as a lone URL).
    const batchFileItems: Array<ImportItem & { kind: "file" }> = [];
    const captureItems: CaptureItem[] = [];
    const storeFirstItems: Array<ImportItem & { kind: "store-first" }> = [];
    // `--keep-raw` is a PER-FILE disposition and the batch door
    // (/import/analyze → /import/apply) has no `keepRaw` half at all. Routing a
    // kept-raw text file through it would accept the flag and silently discard
    // every original — an inert flag rendered as a live one. Send those items
    // down the per-item capture path instead, which is where `keepRaw` exists.
    for (const item of items) {
      if (item.kind === "store-first") {
        storeFirstItems.push(item);
      } else if (isBatchTextItem(item) && !opts.keepRaw) {
        batchFileItems.push(item);
      } else {
        captureItems.push(item);
      }
    }
    if (opts.keepRaw && !opts.json && captureItems.length > 1) {
      log.dim(
        `--keep-raw: importing ${captureItems.length} items one by one (originals are kept one file at a time).`
      );
    }

    // Global batch cap: multi-dir / multi-file inputs can exceed the sync max
    // even when no single directory hit DIR_FILE_CAP.
    if (batchFileItems.length > GLOBAL_BATCH_CAP) {
      truncated = true;
      if (!opts.json) {
        log.warn(
          `${batchFileItems.length} notes found — only the first ${GLOBAL_BATCH_CAP} are taken. ` +
            `Import them in parts or narrow the paths.`
        );
      }
      batchFileItems.length = GLOBAL_BATCH_CAP;
    }

    const grouped = groupBatchFiles(batchFileItems);
    const batchGroups: BatchTextItem[][] = grouped.batches.map((group) =>
      group.map(toBatchTextItem)
    );
    captureItems.push(...grouped.single);

    // Attachments: binaries (images, PDFs, audio…) next to notes, or several
    // of them. Asked about ONCE, then run without a prompt each. A lone binary
    // keeps its own preview and prompt.
    const binaryCapture = captureItems.filter(
      (i): i is ImportItem & { kind: "file" } => i.kind === "file" && i.file.encoding === "base64"
    );
    const attachmentCount = binaryCapture.length + storeFirstItems.length;
    const attachmentMode =
      attachmentCount > 0 && (batchGroups.length > 0 || attachmentCount > 1);
    const otherCapture = attachmentMode
      ? captureItems.filter((i) => !(i.kind === "file" && i.file.encoding === "base64"))
      : captureItems;

    if (opts.engine !== undefined && opts.ai !== false) {
      const why: string[] = [];
      for (const group of batchGroups) {
        const source = sourceForBatchItems(group);
        if (batchReadsWithAi({ ai: opts.ai, source, dryRun: opts.dryRun, fileCount: group.length })) continue;
        why.push(
          source === "csv"
            ? "a CSV is read as a table"
            : `a preview of more than ${DRY_RUN_AI_MAX_NOTES} notes reads without the AI`
        );
      }
      if (captureItems.length + storeFirstItems.length > 0) {
        why.push("a lone file, URL, attachment or --keep-raw file is imported on its own, with no engine");
      }
      if (why.length > 0) sayEngineIgnored(`${why.join("; ")}.`);
    }

    if (!opts.json) {
      const parts: string[] = [];
      for (const group of batchGroups) {
        const csv = sourceForBatchItems(group) === "csv";
        parts.push(`${group.length} ${csv ? "CSV file" : "note"}${group.length !== 1 ? "s" : ""}`);
      }
      if (attachmentMode) {
        parts.push(`${attachmentCount} attachment${attachmentCount !== 1 ? "s" : ""}`);
      }
      const others = otherCapture.length + (attachmentMode ? 0 : storeFirstItems.length);
      if (others > 0) parts.push(`${others} other item${others !== 1 ? "s" : ""}`);
      log.info(`Importing ${parts.join(" + ")}${opts.dryRun ? " (dry run)" : ""}.`);
    }

    // One shared readline for all interactive confirmations (human, non-json).
    const interactive = !opts.json && !opts.dryRun && !opts.yes;
    const rl = interactive ? readline.createInterface({ input, output }) : undefined;

    // Only the batch doors (analyze / enqueue-corpus) carry the id.
    const sentSourceRootId = batchGroups.length > 0 ? sourceRootId : undefined;
    // The folder keeps the id once the pod accepts; an explicit --source-id is not written.
    const idFolder = opts.sourceId === undefined && sentSourceRootId ? inputs[0] : undefined;
    let idWriteTried = false;
    const onAccepted = () => {
      if (!idFolder || !sentSourceRootId || opts.dryRun || idWriteTried) return;
      idWriteTried = true;
      keepSourceId(idFolder, sentSourceRootId, sayIdProblem);
    };
    const outcomes: ItemOutcome[] = [];
    let attachmentsDeclined = 0;
    try {
      // The attachments question, ONCE and before anything is sent: the
      // person can then leave while the notes import. Default no when nobody
      // can answer; --yes is yes; a dry run previews them.
      let attachmentsYes = Boolean(opts.yes) || Boolean(opts.dryRun);
      if (attachmentMode && !attachmentsYes && rl) {
        const also = batchGroups.length > 0 ? "Also import" : "Import";
        const answer = await rl.question(
          chalk.bold(`${also} ${attachmentCount} attachment${attachmentCount !== 1 ? "s" : ""} (images, PDFs)? [y/N] `)
        );
        attachmentsYes = answer.trim().toLowerCase() === "y";
      }

      // Per-item capture (a lone file, URLs, kept-raw text): its own preview + prompt.
      const captureOne = async (item: CaptureItem, attachment: boolean): Promise<ItemOutcome> => {
        try {
          return await processItem(
            item,
            opts,
            cfg,
            userId,
            // A file's --home-map space is its pin, else --workspace.
            (item.kind === "file" ? homeForPath(item.path, homeMap)?.workspaceId : undefined) ??
              wsOverride,
            projOverride,
            sessionId,
            rl,
            attachment
          );
        } catch (e) {
          // Never abort the whole run on one bad item — collect + continue.
          if (e instanceof BodyTooLargeError) {
            // Refused BEFORE sending: skipped, with the reason.
            if (!opts.json) log.warn(`  ${item.label}: skipped — ${e.message}`);
            return { label: item.label, status: "skipped", skipReason: e.message };
          }
          const error = payloadTooLargeMessage(e, "this item") ?? (e as Error).message;
          if (!opts.json) log.error(`  ${item.label}: ${error}`);
          return { label: item.label, status: "failed", error };
        }
      };

      for (const item of otherCapture) outcomes.push(await captureOne(item, false));

      if (attachmentMode && !attachmentsYes) {
        attachmentsDeclined = attachmentCount;
        for (const it of [...binaryCapture, ...storeFirstItems]) {
          outcomes.push({ label: it.label, status: "skipped", workspaceId: wsOverride ?? null });
        }
      } else if (attachmentMode) {
        if (!opts.json && binaryCapture.length > 0) {
          log.heading(`▸ ${binaryCapture.length} attachment${binaryCapture.length !== 1 ? "s" : ""}`);
        }
        for (const [i, item] of binaryCapture.entries()) {
          const o = await captureOne(item, true);
          outcomes.push(o);
          if (!opts.json) {
            const line = attachmentLine(o);
            if (line) log.info(`  ${i + 1}/${binaryCapture.length} ${line}`);
          }
        }
      }

      if (storeFirstItems.length > 0 && !(attachmentMode && !attachmentsYes)) {
        try {
          outcomes.push(
            ...(await processStoreFirstFiles(storeFirstItems, opts, cfg, wsOverride, rl, attachmentMode))
          );
        } catch (e) {
          const error = (e as Error).message;
          if (!opts.json) log.error(`  large files: ${error}`);
          for (const it of storeFirstItems) outcomes.push({ label: it.label, status: "failed", error });
        }
      }

      // The notes last: the background import is the one that tells the
      // person they may close the terminal, so nothing may be left to send
      // from here after it.
      for (const batchCandidates of batchGroups) {
        try {
          outcomes.push(
            await processBatchImport(
              batchCandidates,
              opts,
              cfg,
              userId,
              wsOverride,
              projOverride,
              sessionId,
              rl,
              homeMap,
              sourceRootId,
              onAccepted
            )
          );
        } catch (e) {
          const error =
            payloadTooLargeMessage(e, `the batch of ${batchCandidates.length} files`) ?? (e as Error).message;
          const homeless = needsAHomeLines(e);
          if (!opts.json) {
            if (homeless) {
              log.error(`  ${homeless[0]}`);
              for (const line of homeless.slice(1)) log.dim(`  ${line}`);
            } else log.error(`  ${error}`);
          }
          outcomes.push({
            label: `batch (${batchCandidates.length} files)`,
            status: "failed",
            error,
          });
        }
      }
    } finally {
      rl?.close();
    }

    // Fold read-time failures (missing paths) into the outcome list.
    for (const f of failures) outcomes.push({ label: f.label, status: "failed", error: f.error });
    // And the files never sent (too big for every door, a refused type).
    for (const s of notSent) outcomes.push({ label: s.label, status: "skipped", skipReason: s.reason });

    if (opts.json) {
      // Surface analyze/apply payloads for the batch path (agents need ops + receipt).
      const batchOutcome = outcomes.find((o) => o.batch);
      console.log(
        JSON.stringify(
          {
            imported: outcomes,
            truncated,
            ...(sentSourceRootId ? { sourceRootId: sentSourceRootId } : {}),
            ...(batchOutcome?.batch?.analyze ? { analyze: batchOutcome.batch.analyze } : {}),
            ...(batchOutcome?.batch?.apply ? { apply: batchOutcome.batch.apply } : {}),
            // Background corpus path: a script needs the jobId + final state to
            // decide whether to re-poll, and nextSteps to chain the review.
            ...(batchOutcome?.batch?.corpus
              ? {
                  corpus: batchOutcome.batch.corpus,
                  // Where the run is followed on the pod (null on a pod that
                  // returns no run session).
                  runUrl: batchOutcome.batch.corpus.runUrl ?? null,
                  sessionId: batchOutcome.batch.corpus.sessionId ?? null,
                  nextSteps: FLOW.afterCorpusImport(),
                }
              : {}),
          },
          null,
          2
        )
      );
    } else {
      log.blank();
      log.heading("Import summary");
      for (const line of importSummaryLines(outcomes, {
        podUrl: cfg.podUrl,
        sourceRootId: sentSourceRootId,
        idKept: idFolder ? readSourceIdFile(idFolder).state === "held" : false,
        attachmentsDeclined,
      })) {
        if (line.level === "warn") log.warn(`  ${line.text}`);
        else if (line.level === "dim") log.dim(line.text);
        else log.info(`  ${line.text}`);
      }
    }

    // Only hard-exit on a non-zero code: a plain `return` lets Node flush the
    // (possibly large) --json payload it just wrote to stdout.
    const code = importExitCode(outcomes);
    if (code !== 0) process.exit(code);
  } catch (e) {
    renderHubError(e);
    process.exit(1);
  }
}
