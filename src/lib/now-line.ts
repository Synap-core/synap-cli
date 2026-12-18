/**
 * The status line's 4th line: what this conversation is doing NOW, and what it
 * is waiting on. Built only from local files (Claude Code's process registry,
 * the transcript index): no network, ever.
 *
 *   ✋ needs you · permission prompt          the registry says it waits for the person
 *   ▶ working · 4m · ⏳ 2 · …                 a turn is running (open waits follow)
 *   ⏳ waiting on 2 · Serve the build 10m · …  idle, with background work still open
 *   ■ stopped · nothing running · 12m         idle with nothing open: the cue to prompt
 *
 * `buildNowLine` is pure (time and width come in as arguments) so
 * every state is testable from fixtures.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenTask } from "./transcript-index.js";
import { AMBER as A, BOLD_YELLOW as Y, CYAN as C, DIM as D, RESET as X, safeText } from "./term.js";

export const DEFAULT_WIDTH = 120;

// ── Claude Code's process registry ─────────────────────────────────────

export interface RegistryEntry {
  pid?: number;
  sessionId: string;
  status?: string; // busy | idle | waiting | shell | …
  waitingFor?: string;
  statusUpdatedAt?: number; // ms
  startedAt?: number; // ms, the Claude Code process start
}

/**
 * The registry file (`~/.claude/sessions/<pid>.json`) whose `sessionId` is
 * this conversation; the most recently updated one when a resumed
 * conversation left several. Null when there is none (or no registry at all).
 */
export function readRegistry(sessionId: string, dir = path.join(os.homedir(), ".claude", "sessions")): RegistryEntry | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let best: RegistryEntry | null = null;
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const e = JSON.parse(fs.readFileSync(path.join(dir, n), "utf-8")) as RegistryEntry;
      if (e?.sessionId !== sessionId) continue;
      if (!best || (e.statusUpdatedAt ?? 0) > (best.statusUpdatedAt ?? 0)) best = e;
    } catch {
      /* a file mid-write */
    }
  }
  return best;
}

// ── Formatting helpers ─────────────────────────────────────────────────

export function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}`;
  return `${Math.floor(h / 24)}d`;
}

// Colours and OSC 8 links (whose URL is never seen).
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b]*\x1b\\/g;
export function visibleLength(s: string): number {
  return [...s.replace(ANSI, "")].length;
}

/** A piece of text as the terminal shows it: control characters out (term.ts), at most `max` characters. */
export function clip(s: string, max: number): string {
  const chars = [...safeText(s)];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

export interface NowInput {
  now: number;
  registry: RegistryEntry | null;
  open: OpenTask[];
  width?: number;
  /** When the registry has no status time: the transcript's last event. */
  lastActivityAt?: number;
}

/** Every item worth showing: what is still open. */
export function nowItems(input: NowInput): string[] {
  const { now, registry, open } = input;
  const items: string[] = [];
  // A task launched by an earlier Claude Code process died with it (Claude
  // Code marks it stopped on resume): only this process's tasks are open.
  const since = registry?.startedAt ?? 0;
  // A shell killed by hand (`kill`, a Monitor timeout) leaves no transcript
  // marker, so the index keeps it open. Claude Code itself knows: an ended
  // turn reads `shell` while a background shell is live and `idle` once none
  // is (seen 2026-10-29: every `idle` session's task outputs were held open by
  // no process; `shell` ones had live holders). So `idle` closes the shells.
  const shellsGone = registry?.status === "idle";
  for (const t of [...open].sort((a, b) => a.startedAt - b.startedAt)) {
    if (t.startedAt < since) continue;
    if (shellsGone && (t.kind === "bash" || t.kind === "monitor")) continue;
    items.push(`${clip(t.description || t.kind, 40)} ${D}${age(now - t.startedAt)}${X}`);
  }
  return items;
}

export function capped(head: string, items: string[], width: number): string {
  let line = head;
  for (let i = 0; i < items.length; i++) {
    const rest = items.length - i - 1;
    const more = rest > 0 ? ` ${D}· +${rest} more${X}` : "";
    const next = `${line} ${D}·${X} ${items[i]}`;
    if (visibleLength(next) + visibleLength(more) > width && i > 0) {
      return `${line} ${D}· +${items.length - i} more${X}`;
    }
    line = next;
  }
  return line;
}

/** The 4th line. */
export function buildNowLine(input: NowInput): string {
  const { now, registry } = input;
  const width = input.width && input.width > 20 ? input.width : DEFAULT_WIDTH;
  const open = nowItems(input);
  const status = registry?.status;
  const since = registry?.statusUpdatedAt ?? input.lastActivityAt;

  if (status === "waiting") {
    return `${Y}✋ needs you${X} ${D}·${X} ${clip(registry?.waitingFor || "your answer", width - 16)}`;
  }
  if (status === "busy") {
    const head = `${C}▶ working${X}${since ? ` ${D}· ${age(now - since)}${X}` : ""}`;
    return capped(open.length ? `${head} ${D}·${X} ⏳ ${open.length}` : head, open, width);
  }
  if (open.length) return capped(`${Y}⏳ waiting on ${open.length}${X}`, open, width);
  // Nothing open: the turn is over and nothing will wake it — the cue to prompt.
  if (!registry) return `${D}○ no session status${X}`;
  // idle, shell (a turn ended) and any status this CLI does not know yet
  return `${A}■ stopped${X} ${D}· nothing running${since ? ` · ${age(now - since)}` : ""}${X}`;
}
