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
import { RUN_MCP_SERVER } from "../commands/worker-run-report.js";

/*
 * Mirrors of the pod's leaf `@synap-core/types/agent-template` (backend#1861:
 * `MCP_CONFIG_FORMATS`, `MCP_ENTRY_SHAPES`, `MCP_ENV_VARIABLES`), the shapes
 * this CLI writes. TODO(@synap-core/types/agent-template): import them once a
 * published types release carries them (1.12.17 does not).
 */
export const MCP_CONFIG_FORMATS = ["yaml", "json", "toml"] as const;
/**
 *   url-headers      { url, headers: { Authorization: "Bearer <key>" } }: Hermes.
 *   url-env-headers  { url, bearer_token_env_var, env_http_headers }: Codex. The
 *                    file holds variable NAMES only, never the key: the worker
 *                    starts each run with their values (`runMcpEnv`).
 */
export const MCP_ENTRY_SHAPES = ["url-headers", "url-env-headers"] as const;
/** The variables a `url-env-headers` entry names: the key, and each run header's. */
export const MCP_ENV_VARIABLES = {
  key: "SYNAP_MCP_KEY",
  headers: {
    "X-Synap-Session": "SYNAP_MCP_SESSION",
    "X-Synap-Process": "SYNAP_MCP_PROCESS",
    "X-Synap-Runner": "SYNAP_MCP_RUNNER",
  },
} as const;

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

/**
 * The name the pod's server is written under. A `url-env-headers` entry
 * reaches the pod only inside a worker run (its key comes from the run's
 * environment), so it is the run's own server, the one every worker prompt
 * names (`RUN_MCP_SERVER`): it never takes the place of the person's own
 * entry (`synap`, signed in as the person). An entry that holds the key is
 * named after its pod (`podNamed`: `mcpServerNameFromPodUrl`), as before.
 */
export function templateMcpServerName(spec: AgentMcpSpec, podNamed: string): string {
  return spec.entry === "url-env-headers" ? RUN_MCP_SERVER : podNamed;
}

/** The server's entry in the template's shape. */
function mcpEntry(spec: AgentMcpSpec, url: string, apiKey: string | undefined): Record<string, string | Record<string, string>> {
  if (spec.entry === "url-env-headers") {
    return { url, bearer_token_env_var: MCP_ENV_VARIABLES.key, env_http_headers: { ...MCP_ENV_VARIABLES.headers } };
  }
  if (!apiKey) throw new Error(`the "${spec.entry}" entry holds the agent's key, and none was given`);
  return { url, headers: { Authorization: `Bearer ${apiKey}` } };
}

/**
 * Put the pod's MCP server (`serverName`) in the program's own config, the
 * rest of the file kept. Returns the file and what changed. `apiKey` is
 * needed only by an entry that holds it (`url-headers`).
 */
export function writeTemplateMcp(
  spec: AgentMcpSpec,
  server: { home: string; serverName: string; url: string; apiKey?: string }
): { file: string; change: McpWriteChange } {
  const file = mcpConfigPath(spec, server.home);
  const entry = mcpEntry(spec, server.url, server.apiKey);
  const keyPath = [...spec.key.split("."), server.serverName];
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
 * At a worker's start: a program whose template's entry is `url-env-headers`
 * gets that entry (re)written under `RUN_MCP_SERVER`, so a run the worker
 * starts always finds the server its prompt names, whichever door set the
 * agent up. `null`: the template declares no such entry (nothing to do; an
 * entry that holds a key is written at setup only).
 */
export function ensureRunMcpEntry(
  spec: AgentMcpSpec | null | undefined,
  home: string,
  url: string
): { file: string; change: McpWriteChange } | null {
  if (spec?.entry !== "url-env-headers") return null;
  return writeTemplateMcp(spec, { home, serverName: RUN_MCP_SERVER, url });
}

/**
 * The environment a run is started with, for a `url-env-headers` entry: the
 * key and each run header, read from the run's OWN MCP config (`runMcpConfig`,
 * the one derivation of a run's headers). A header the run does not send sets
 * no variable (the program then sends no such header).
 */
export function runMcpEnv(runConfig: { mcpServers: Record<string, unknown> }): Record<string, string> {
  const headers = (runConfig.mcpServers[RUN_MCP_SERVER] as { headers?: Record<string, string> } | undefined)?.headers ?? {};
  const env: Record<string, string> = {};
  const key = /^Bearer\s+(\S+)$/.exec(headers.Authorization ?? "")?.[1];
  if (key) env[MCP_ENV_VARIABLES.key] = key;
  for (const [header, name] of Object.entries(MCP_ENV_VARIABLES.headers)) {
    if (headers[header]) env[name] = headers[header];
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
