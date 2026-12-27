/**
 * synap doc create / synap doc update
 *
 * Manage documents on the pod: markdown, or an html page that pod admin runs
 * at /open/<id> in an isolated frame (inline only, no network, at most 2 MB).
 *
 * Usage:
 *   synap doc create --title "My Doc" --content "# Hello" [--workspace <id>] [--open]
 *   synap doc create --title "My Doc" --file ./notes.md [--open]
 *   synap doc create --title "Report" --file ./report.html   (type html, from the extension)
 *   synap doc create --title "Report" --type html --content "<!doctype html>..."
 *   echo "# Hello" | synap doc create --title "My Doc"
 *
 *   synap doc update <id> --content "new body"
 *   synap doc update <id> --file ./notes.md
 *   echo "updated" | synap doc update <id>
 *   synap doc update <id> --section risks --section-title "Risks" --file ./risks.md
 *   synap doc update <id> --replace "ships Friday" --with "ships Monday"
 *   synap doc update <id> --block summary --file ./summary.html
 *
 * API:
 *   POST  /api/hub/documents            — { userId, workspaceId?, title, content?, type? }
 *   PATCH /api/hub/documents/:id        — { userId, content, baseRevision? } (full replace)
 *   POST  /api/hub/documents/:id/patch  — { userId, ops, baseRevision? } (--replace, --section, --block: targeted ops)
 */

import { readFileSync } from "fs";
import { log } from "../utils/logger.js";
import {
  resolveHubConfig,
  resolveUserId,
  hubPost,
  hubPatch,
} from "../lib/hub-client.js";
import { writeGovernance } from "../lib/capture-lane.js";
import { openInBrowser } from "./open.js";
import { createSurfaceFor, parseForAnchor, reportSurfaceCreate, type CreateSurfaceRequest } from "./surfaces.js";

export interface DocCreateOpts {
  title: string;
  content?: string;
  file?: string;
  /** "markdown" (default) or "html"; a `.html` / `.htm` --file means html. */
  type?: string;
  workspace?: string;
  /** `<kind>:<id>`: make the document FOR that object, in one act (POST /surfaces). */
  for?: string;
  open?: boolean;
  json?: boolean;
  podUrl?: string;
  apiKey?: string;
}

export interface DocUpdateOpts {
  content?: string;
  file?: string;
  /** Write ONE section (by id) instead of replacing the whole body. */
  section?: string;
  /** The section's heading (required with --section). */
  sectionTitle?: string;
  /** Passages to replace, paired in order with `with`. */
  replace?: string[];
  with?: string[];
  /** Write ONE block (by id) of an HTML page. */
  block?: string;
  /** The revision you read; the edit is refused if the document moved. */
  baseRevision?: string;
  open?: boolean;
  json?: boolean;
  podUrl?: string;
  apiKey?: string;
}

export interface DocReferenceOpts {
  title: string;
  workspace?: string;
  open?: boolean;
  json?: boolean;
  podUrl?: string;
  apiKey?: string;
}

/** Read content from --content flag, --file flag, or stdin (in that priority order). */
async function resolveContent(
  content: string | undefined,
  file: string | undefined
): Promise<string | undefined> {
  if (content !== undefined) return content;
  if (file) {
    try {
      return readFileSync(file, "utf-8");
    } catch (e) {
      log.error(`Cannot read file: ${file} — ${(e as Error).message}`);
      process.exit(1);
    }
  }
  // stdin — only when it's a pipe (not a TTY)
  if (!process.stdin.isTTY) {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      process.stdin.on("data", (chunk) => chunks.push(chunk as Buffer));
      process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
      process.stdin.on("error", reject);
    });
  }
  return undefined;
}

const DOC_TYPES = ["markdown", "html"] as const;
type DocType = (typeof DOC_TYPES)[number];

/** --type wins; otherwise a `.html` / `.htm` --file is a page; else markdown. */
export function resolveDocType(
  type: string | undefined,
  file: string | undefined
): DocType {
  if (type !== undefined) {
    if ((DOC_TYPES as readonly string[]).includes(type)) return type as DocType;
    log.error(`--type must be "markdown" or "html", not "${type}".`);
    process.exit(1);
  }
  return file && /\.html?$/i.test(file) ? "html" : "markdown";
}

export async function docCreate(opts: DocCreateOpts): Promise<void> {
  const anchor = opts.for !== undefined ? parseForAnchor(opts.for) : null;
  if (opts.for !== undefined && !anchor) {
    log.error(`--for takes <kind>:<id> (e.g. entity:<uuid>), not "${opts.for}".`);
    process.exit(1);
  }
  try {
    const type = resolveDocType(opts.type, opts.file);
    const cfg = await resolveHubConfig(opts);

    // --for: the document and its link to the object are ONE governed act
    // (POST /surfaces). Stored in the object's space unless --workspace says.
    if (anchor) {
      const content = await resolveContent(opts.content, opts.file);
      const req: CreateSurfaceRequest = {
        anchor,
        body: type === "html" ? "html" : "document",
        title: opts.title,
        spec: {
          ...(content !== undefined ? { content } : {}),
          ...(opts.workspace ? { workspaceId: opts.workspace } : {}),
        },
      };
      const made = await createSurfaceFor(cfg, req);
      if (opts.json) console.log(JSON.stringify(made, null, 2));
      else reportSurfaceCreate(made, req, cfg.podUrl);
      const surface = made.surface as { id?: unknown } | undefined;
      if (opts.open && made.status !== "proposed" && typeof surface?.id === "string") {
        await openInBrowser({ kind: "document", id: surface.id });
      }
      return;
    }

    const userId = await resolveUserId(cfg);
    const workspaceId = opts.workspace ?? cfg.workspaceId;

    if (!workspaceId) {
      log.error(
        "Workspace ID required. Use --workspace <id> or set active workspace with: synap use <id>"
      );
      process.exit(1);
    }

    const content = await resolveContent(opts.content, opts.file);

    const body: Record<string, unknown> = {
      userId,
      workspaceId,
      title: opts.title,
      type,
    };
    if (content !== undefined) body.content = content;

    const res = (await hubPost("/documents", body, cfg)) as Record<
      string,
      unknown
    >;

    const doc =
      (res.document as Record<string, unknown> | undefined) ?? res;
    const id = String(doc.id ?? res.id ?? "");
    const isProposed = res.status === "proposed" || Boolean(res.proposalId);

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    // What the pod says on the receipt (for a page: code or assets it loads
    // from the network, which never load in its frame).
    if (Array.isArray(res.warnings)) {
      for (const w of res.warnings) log.warn(String(w));
    }

    if (isProposed) {
      // A proposal is normal — the write is queued for review, not a failure.
      log.info(`Document: ${opts.title} — proposed (under review)`);
      const proposalId = String(res.proposalId ?? "");
      if (proposalId) log.dim(`  proposal: ${proposalId}`);
      if (res.reviewUrl) log.dim(`  review: ${String(res.reviewUrl)}`);
      return;
    }

    log.success(`Document created: ${opts.title}`);
    log.dim(`  id: ${id}`);
    if (type === "html") log.dim(`  a page: pod admin runs it at /open/${id}`);
    log.dim(`  open in browser: synap open document ${id}`);

    if (opts.open && id) {
      await openInBrowser({ kind: "document", id });
    }
  } catch (e) {
    log.error("Error: " + (e as Error).message);
    process.exit(1);
  }
}

/**
 * synap doc reference <url> — create an external reference document (no bytes).
 * Reuses the same POST /api/hub/documents door as `doc create`, sending a `url`
 * field instead of `content`.
 */
export async function docReference(
  url: string,
  opts: DocReferenceOpts
): Promise<void> {
  try {
    const cfg = await resolveHubConfig(opts);
    const userId = await resolveUserId(cfg);
    const workspaceId = opts.workspace ?? cfg.workspaceId;

    const body: Record<string, unknown> = {
      userId,
      title: opts.title,
      url,
    };
    // A reference can be pod-wide; only scope it when a workspace is available.
    if (workspaceId) body.workspaceId = workspaceId;

    const res = (await hubPost("/documents", body, cfg)) as Record<
      string,
      unknown
    >;

    // `/documents` returns the row directly — no `{ document: … }` wrapper.
    const id = String(res.id ?? "");

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (writeGovernance(res) === "proposed") {
      // A proposal is normal — the write is queued for review, not a failure.
      // Mirror `synap upload`'s neutral phrasing (info, not warn).
      log.info(`Reference: ${opts.title} — proposed (under review)`);
      const proposalId = String(res.proposalId ?? "");
      if (proposalId) log.dim(`  proposal: ${proposalId}`);
      if (res.reviewUrl) log.dim(`  review: ${String(res.reviewUrl)}`);
      return;
    }

    log.success(`Reference created: ${opts.title}`);
    log.dim(`  url: ${url}`);
    log.dim(`  id: ${id}`);

    if (opts.open && id) {
      await openInBrowser({ kind: "document", id });
    }
  } catch (e) {
    log.error("Error: " + (e as Error).message);
    process.exit(1);
  }
}

/**
 * The targeted ops the flags ask for, or null for a whole-body replace. Throws
 * on a combination that would silently drop part of what was asked.
 */
export function docUpdateOps(
  opts: Pick<
    DocUpdateOpts,
    "content" | "file" | "section" | "sectionTitle" | "replace" | "with" | "block"
  >,
  content: string | undefined
): Array<Record<string, unknown>> | null {
  const olds = opts.replace ?? [];
  const news = opts.with ?? [];
  if (olds.length || news.length) {
    if (olds.length !== news.length) {
      throw new Error("Give one --with for every --replace.");
    }
    if (
      opts.content !== undefined ||
      opts.file !== undefined ||
      opts.section !== undefined ||
      opts.block !== undefined
    ) {
      throw new Error(
        "--replace takes its text from --with: drop --content, --file, --section and --block."
      );
    }
    return olds.map((old, i) => ({ op: "replace_text", old, new: news[i] }));
  }
  if (opts.section !== undefined && opts.block !== undefined) {
    throw new Error("Use --section or --block, not both.");
  }
  if (opts.section !== undefined) {
    if (!opts.sectionTitle) {
      throw new Error("--section needs --section-title (the section's heading).");
    }
    return [
      {
        op: "upsert_section",
        id: opts.section,
        title: opts.sectionTitle,
        body: content,
      },
    ];
  }
  if (opts.block !== undefined) {
    return [{ op: "replace_block", blockId: opts.block, html: content }];
  }
  return null;
}

export async function docUpdate(
  documentId: string,
  opts: DocUpdateOpts
): Promise<void> {
  try {
    const cfg = await resolveHubConfig(opts);
    const userId = await resolveUserId(cfg);

    // --replace carries its own text: never wait on stdin for it.
    const passages = Boolean(opts.replace?.length || opts.with?.length);
    const content = passages
      ? undefined
      : await resolveContent(opts.content, opts.file);

    if (!passages && content === undefined) {
      log.error(
        "Provide --content, --file, or pipe stdin to supply new content."
      );
      process.exit(1);
    }

    let baseRevision: number | undefined;
    if (opts.baseRevision !== undefined) {
      baseRevision = Number(opts.baseRevision);
      if (!Number.isInteger(baseRevision) || baseRevision < 0) {
        log.error("--base-revision must be a whole number (the `revision` a read returned).");
        process.exit(1);
      }
    }

    // Targeted ops go to the patch door; otherwise the content replaces the
    // whole body (PATCH, an alias of the same door).
    const ops = docUpdateOps(opts, content);
    const base = baseRevision !== undefined ? { baseRevision } : {};
    const res = (
      ops
        ? await hubPost(
            `/documents/${documentId}/patch`,
            { userId, ops, ...base },
            cfg
          )
        : await hubPatch(
            `/documents/${documentId}`,
            { userId, content, ...base },
            cfg
          )
    ) as Record<string, unknown>;

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    const isProposed = res.status === "proposed" || Boolean(res.proposalId);
    if (isProposed) {
      // A proposal is normal — the write is queued for review, not a failure.
      log.info(`Update: ${documentId.slice(0, 8)}… — proposed (under review)`);
      const proposalId = String(res.proposalId ?? "");
      if (proposalId) log.dim(`  proposal: ${proposalId}`);
      if (res.reviewUrl) log.dim(`  review: ${String(res.reviewUrl)}`);
      if (!ops) {
        log.dim(
          "  Targeted edits may apply at once when your rules allow: send only what changed with --replace <old> --with <new>, --section, or --block."
        );
      } else if (res.hint) {
        log.dim(`  ${String(res.hint)}`);
      }
      return;
    }

    log.success(`Document updated: ${documentId.slice(0, 8)}…`);

    if (opts.open) {
      await openInBrowser({ kind: "document", id: documentId });
    }
  } catch (e) {
    log.error("Error: " + (e as Error).message);
    process.exit(1);
  }
}
