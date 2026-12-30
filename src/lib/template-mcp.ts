/**
 * Where an agent TEMPLATE's program reads its MCP servers (`spec.mcp`), and
 * the one writer that puts the pod's server there, so `synap agents add
 * <slug>` leaves the program connected with no hand edit (Hermes first), and
 * the worker starts each run with what that entry reads (Codex).
 *
 * The template says it as data, never as a command:
 *
 *   spec:
 *     mcp:
 *       config: "~/.hermes/config.yaml"   # under the person's home, always
 *       format: yaml                      # yaml | json | toml
 *       key: mcp_servers                  # the map the server goes under (dot path)
 *       entry: url-headers                # see MCP_ENTRY_SHAPES
 *
 * A file that holds the agent's key afterwards is written 0600, atomically,
 * and the rest of it is kept (YAML comments included; in TOML every other
 * table byte for byte).
 */

import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { writeFileAtomic } from "./atomic-file.js";
import { RUN_MCP_SERVER, runMcpConfig, runMcpUrl } from "../commands/worker-run-report.js";

/*
 * Mirrors of the pod's leaf `@synap-core/types/agent-template` (backend#1861:
 * `MCP_CONFIG_FORMATS`, `MCP_ENTRY_SHAPES`, `MCP_ENV_VARIABLES.key`), the
 * shapes this CLI writes. TODO(@synap-core/types/agent-template): import them
 * once a published types release carries them (1.12.17 does not).
 */
export const MCP_CONFIG_FORMATS = ["yaml", "json", "toml"] as const;
/**
 *   url-headers       { url, headers: { Authorization: "Bearer <key>" } }: Hermes.
 *   http-url-headers  { type: "http", url, headers }: Claude Code. The key is in
 *                     the file: each program that reads this shape names a
 *                     variable its own way, and the shape does not say which.
 *   url-env-headers   { url, bearer_token_env_var, env_http_headers }: Codex. The
 *                     file holds variable NAMES only, never the key: the worker
 *                     starts each run with their values (`runMcpEnv`).
 *   url-http-headers  Codex too, with the key in the file (`http_headers`). It is
 *                     written as `url-env-headers`: the same program reads both,
 *                     its file is also the person's own, and a variable carries
 *                     the key.
 */
export const MCP_ENTRY_SHAPES = ["url-headers", "http-url-headers", "url-http-headers", "url-env-headers"] as const;
/** The variable a `url-env-headers` entry reads the agent's key from (`bearer_token_env_var`). */
export const MCP_KEY_ENV = "SYNAP_MCP_KEY";

/**
 * The variable a run header's value is read from: `X-Synap-Session` →
 * `SYNAP_MCP_SESSION` (the pod's `MCP_ENV_VARIABLES.headers` follow this rule).
 */
export function runHeaderEnv(header: string): string {
  return `SYNAP_MCP_${header.replace(/^X-Synap-/i, "").replace(/-/g, "_").toUpperCase()}`;
}

/**
 * Every header a program run's own MCP config can carry besides its key, read
 * off `runMcpConfig` (built from `workerRunHeaders`, the one derivation of a
 * run's headers) with every optional fact present: a program run sends what a
 * Claude run sends (conversation, process and its state, session, runner,
 * model), so the pod records its runner row the same way.
 */
export function runEnvHeaders(): string[] {
  const sample = runMcpConfig("https://pod.invalid", "k", "00000000-0000-4000-8000-000000000000", "host:1:1", "gpt-5-codex", {
    sessionId: "s",
    mode: "once",
    program: "program",
  });
  return Object.keys(runServerHeaders(sample)).filter((h) => h !== "Authorization");
}

/** The headers of a run config's pod server (`RUN_MCP_SERVER`). */
function runServerHeaders(runConfig: { mcpServers: Record<string, unknown> }): Record<string, string> {
  return (runConfig.mcpServers[RUN_MCP_SERVER] as { headers?: Record<string, string> } | undefined)?.headers ?? {};
}

export interface AgentMcpSpec {
  /** `~/…`: a file under the person's home. */
  config: string;
  format: (typeof MCP_CONFIG_FORMATS)[number];
  /** Dot path of the map the server goes under (`mcp_servers`, `mcp.servers`). */
  key: string;
  entry: (typeof MCP_ENTRY_SHAPES)[number];
}

/**
 * `spec.mcp` read strictly: `null` when the template declares none; a block
 * that is not one THROWS (a template that says where its config lives but
 * cannot be read is not "no config").
 */
export function parseMcpSpec(slug: string, raw: unknown): AgentMcpSpec | null {
  if (raw == null) return null;
  const m = raw as Partial<Record<keyof AgentMcpSpec, unknown>>;
  const bad = (why: string) => new Error(`The agent template "${slug}" declares an MCP config Synap cannot use: ${why}.`);
  if (typeof m.config !== "string" || !m.config.startsWith("~/")) throw bad("`config` must be a path under ~/");
  if (!MCP_CONFIG_FORMATS.includes(m.format as AgentMcpSpec["format"])) throw bad(`\`format\` must be ${MCP_CONFIG_FORMATS.join(" or ")}`);
  if (typeof m.key !== "string" || !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(m.key)) throw bad("`key` must be a dot path");
  const entry = m.entry ?? "url-headers";
  if (!MCP_ENTRY_SHAPES.includes(entry as AgentMcpSpec["entry"])) throw bad(`\`entry\` must be ${MCP_ENTRY_SHAPES.join(" or ")}`);
  return { config: m.config, format: m.format as AgentMcpSpec["format"], key: m.key, entry: entry as AgentMcpSpec["entry"] };
}

/** The config file, resolved under `home`. A path that leaves home THROWS. */
export function mcpConfigPath(spec: AgentMcpSpec, home: string): string {
  const file = path.resolve(home, spec.config.slice(2));
  if (!file.startsWith(path.resolve(home) + path.sep)) {
    throw new Error(`The MCP config "${spec.config}" is not under your home folder: refused.`);
  }
  return file;
}

export type McpWriteChange = "added" | "updated" | "unchanged";

/** The server's entry in the template's shape. */
function mcpEntry(spec: AgentMcpSpec, url: string, apiKey: string | undefined): Record<string, string | Record<string, string>> {
  if (spec.entry === "url-env-headers" || spec.entry === "url-http-headers") {
    return { url, bearer_token_env_var: MCP_KEY_ENV, env_http_headers: Object.fromEntries(runEnvHeaders().map((h) => [h, runHeaderEnv(h)])) };
  }
  if (!apiKey) throw new Error(`the "${spec.entry}" entry holds the agent's key, and none was given`);
  return { ...(spec.entry === "http-url-headers" ? { type: "http" } : {}), url, headers: { Authorization: `Bearer ${apiKey}` } };
}

/**
 * Put the pod's MCP server in the program's own config, the rest of the file
 * kept. Returns the file and what changed. One name and one url, whichever
 * door writes it (setup, a worker's start): the run's own server
 * (`RUN_MCP_SERVER`, the one every worker prompt names; never the person's
 * own `synap` entry) at the run's url (`runMcpUrl`). `apiKey` is needed only
 * by an entry that holds it (`url-headers`, `http-url-headers`).
 */
export function writeTemplateMcp(
  spec: AgentMcpSpec,
  server: { home: string; podUrl: string; apiKey?: string }
): { file: string; change: McpWriteChange } {
  const file = mcpConfigPath(spec, server.home);
  const entry = mcpEntry(spec, runMcpUrl(server.podUrl), server.apiKey);
  const keyPath = [...spec.key.split("."), RUN_MCP_SERVER];
  let before: string | null = null;
  try {
    before = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  let after: string;
  let existed: boolean;
  if (spec.format === "yaml") {
    const doc = parseDocument(before ?? "");
    if (doc.errors.length) throw new Error(`${file} is not valid YAML (${doc.errors[0].message}): fix it, then run this again.`);
    existed = doc.hasIn(keyPath);
    doc.setIn(keyPath, doc.createNode(entry));
    after = doc.toString();
  } else if (spec.format === "toml") {
    ({ after, existed } = writeTomlTable(before ?? "", keyPath, entry, file));
  } else {
    let obj: Record<string, unknown>;
    try {
      obj = before?.trim() ? (JSON.parse(before) as Record<string, unknown>) : {};
    } catch (err) {
      throw new Error(`${file} is not valid JSON (${(err as Error).message}): fix it, then run this again.`);
    }
    let node: Record<string, unknown> = obj;
    for (const k of keyPath.slice(0, -1)) {
      const next = node[k];
      if (next == null) node[k] = {};
      else if (typeof next !== "object" || Array.isArray(next)) throw new Error(`${file}: "${k}" is not a map, so the server cannot go under it.`);
      node = node[k] as Record<string, unknown>;
    }
    existed = keyPath[keyPath.length - 1] in node;
    node[keyPath[keyPath.length - 1]] = entry;
    after = `${JSON.stringify(obj, null, 2)}\n`;
  }
  if (before === after) return { file, change: "unchanged" };
  // It may hold the agent's key (and the person's other servers' keys): owner-only, atomically, whatever mode it had.
  writeFileAtomic(file, after, { mode: 0o600 });
  return { file, change: existed ? "updated" : "added" };
}

/**
 * At a worker's start: a program whose template declares its MCP entry gets
 * it (re)written, so a run the worker starts always finds the server its
 * prompt names, whichever door set the agent up (and an agent set up before
 * the entry was named `RUN_MCP_SERVER` gets it). `null`: the template
 * declares none (nothing to do).
 */
export function ensureRunMcpEntry(
  spec: AgentMcpSpec | null | undefined,
  server: { home: string; podUrl: string; apiKey: string }
): { file: string; change: McpWriteChange } | null {
  return spec ? writeTemplateMcp(spec, server) : null;
}

/**
 * The environment a run is started with, for a `url-env-headers` entry: the
 * key and each run header, read from the run's OWN MCP config (`runMcpConfig`,
 * the one derivation of a run's headers). Every variable the entry names is
 * here: a header this run does not send is `undefined`, so the worker CLEARS
 * one it inherited (a stale value would be sent as this run's).
 */
export function runMcpEnv(runConfig: { mcpServers: Record<string, unknown> }): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { [MCP_KEY_ENV]: undefined };
  for (const h of runEnvHeaders()) env[runHeaderEnv(h)] = undefined;
  for (const [header, value] of Object.entries(runServerHeaders(runConfig))) {
    if (header === "Authorization") env[MCP_KEY_ENV] = /^Bearer\s+(\S+)$/.exec(value)?.[1];
    else env[runHeaderEnv(header)] = value;
  }
  return env;
}

// ─── TOML (Codex's config.toml), without a TOML dependency ───────────────────

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;
const tomlKey = (k: string) => (TOML_BARE_KEY.test(k) ? k : JSON.stringify(k));
/** A TOML basic string: JSON's escapes are TOML's. */
const tomlString = (v: string) => JSON.stringify(v);

/** The table `[a.b.name]` holding `entry`: string values, and maps of strings as inline tables. */
function tomlTable(keyPath: string[], entry: Record<string, string | Record<string, string>>): string[] {
  const lines = [`[${keyPath.map(tomlKey).join(".")}]`];
  for (const [k, v] of Object.entries(entry)) {
    const value =
      typeof v === "string"
        ? tomlString(v)
        : `{ ${Object.entries(v)
            .map(([hk, hv]) => `${tomlKey(hk)} = ${tomlString(hv)}`)
            .join(", ")} }`;
    lines.push(`${tomlKey(k)} = ${value}`);
  }
  return lines;
}

/** The key path of a table header line (`[a."b.c"]`, `[[a]]`), or null for any other line. */
function tomlHeader(line: string): { path: string[]; array: boolean } | null {
  const m = /^\s*(\[\[?)(.*?)\]\]?\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  const inner = m[2]!;
  const out: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (inner[i] === " " || inner[i] === "\t") i++;
    let seg = "";
    if (inner[i] === '"') {
      let j = i + 1;
      while (j < inner.length && inner[j] !== '"') j += inner[j] === "\\" ? 2 : 1;
      try {
        seg = JSON.parse(inner.slice(i, j + 1)) as string;
      } catch {
        return null;
      }
      i = j + 1;
    } else if (inner[i] === "'") {
      const j = inner.indexOf("'", i + 1);
      if (j < 0) return null;
      seg = inner.slice(i + 1, j);
      i = j + 1;
    } else {
      while (i < inner.length && inner[i] !== "." && inner[i] !== " " && inner[i] !== "\t") seg += inner[i++];
    }
    out.push(seg);
    while (inner[i] === " " || inner[i] === "\t") i++;
    if (i < inner.length && inner[i] !== ".") return null;
    i++;
  }
  return { path: out, array: m[1] === "[[" };
}

const samePath = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s === b[i]);
const underPath = (p: string[], root: string[]) => p.length > root.length && root.every((s, i) => s === p[i]);

/**
 * `[a.b.name]` (with its subtables) replaced in place, or appended when there
 * is none. Every other line is kept byte for byte. The server defined some
 * other way (an inline or dotted key under `[a.b]`) is not rewritten: THROWS,
 * rather than leave the file with the key twice.
 */
function writeTomlTable(
  before: string,
  keyPath: string[],
  entry: Record<string, string | Record<string, string>>,
  file: string
): { after: string; existed: boolean } {
  const block = tomlTable(keyPath, entry);
  const lines = before.split("\n");
  const parent = keyPath.slice(0, -1);
  const name = keyPath[keyPath.length - 1]!;
  const quoted = [name, JSON.stringify(name), `'${name}'`].map((k) => k.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"));
  const definesName = new RegExp(`^\\s*(?:${quoted.join("|")})\\s*[.=]`);
  let start = -1;
  let end = lines.length;
  let table: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = tomlHeader(lines[i]!);
    if (h) {
      if (start >= 0 && end === lines.length && !(underPath(h.path, keyPath) && !h.array)) end = i;
      if (start < 0 && !h.array && samePath(h.path, keyPath)) start = i;
      table = h.path;
      continue;
    }
    if (samePath(table, parent) && definesName.test(lines[i]!)) {
      throw new Error(`${file} defines "${name}" under [${parent.join(".")}] in a form Synap does not rewrite: move it to its own [${keyPath.join(".")}] table, or remove it, then run this again.`);
    }
  }
  if (start < 0) {
    const kept = before.replace(/\s+$/, "");
    return { after: `${kept ? `${kept}\n\n` : ""}${block.join("\n")}\n`, existed: false };
  }
  // The blank and comment lines just above the next table are that table's, never ours: kept.
  while (end - 1 > start && /^\s*(?:#.*)?$/.test(lines[end - 1]!)) end--;
  const rest = lines.slice(end);
  const after = [...lines.slice(0, start), ...block, ...(rest.length ? rest : [""])].join("\n");
  return { after, existed: true };
}
