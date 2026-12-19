/**
 * `synap agents add <slug>` for a catalog agent template that says where its
 * program reads MCP servers (`spec.mcp`, Hermes first): the pod's server is
 * written there, the rest of the file kept, owner-only, and nothing outside
 * the person's home is ever written.
 */

import { beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  ensureRunMcpEntry,
  mcpConfigPath,
  MCP_ENV_VARIABLES,
  parseMcpSpec,
  runMcpEnv,
  templateMcpServerName,
  writeTemplateMcp,
  type AgentMcpSpec,
} from "../src/lib/template-mcp.js";
import { RUN_MCP_SERVER, runMcpConfig } from "../src/commands/worker-run-report.js";
import { readAgentTemplateWake } from "../src/lib/agent-template.js";
import { writeTemplateMcpFor } from "../src/lib/agent-door.js";

let home: string;
const HERMES: AgentMcpSpec = { config: "~/.hermes/config.yaml", format: "yaml", key: "mcp_servers", entry: "url-headers" };
const server = () => ({ home, serverName: "synap-me", url: "https://pod.me.synap.live/mcp", apiKey: "sk-agent-1" });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "template-mcp-"));
});

describe("writeTemplateMcp", () => {
  it("adds the server under the template's key, keeps the rest of a YAML config and its comments, 0600", () => {
    const file = path.join(home, ".hermes", "config.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# my settings\nmodel: hermes-4\nmcp_servers:\n  github:\n    command: gh-mcp\n", { mode: 0o644 });

    expect(writeTemplateMcp(HERMES, server())).toEqual({ file, change: "added" });
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("# my settings");
    expect(parseYaml(text)).toEqual({
      model: "hermes-4",
      mcp_servers: {
        github: { command: "gh-mcp" },
        "synap-me": { url: "https://pod.me.synap.live/mcp", headers: { Authorization: "Bearer sk-agent-1" } },
      },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    // Again: nothing to change. A new key: updated in place.
    expect(writeTemplateMcp(HERMES, server()).change).toBe("unchanged");
    expect(writeTemplateMcp(HERMES, { ...server(), apiKey: "sk-agent-2" }).change).toBe("updated");
    expect(parseYaml(fs.readFileSync(file, "utf8")).mcp_servers["synap-me"].headers.Authorization).toBe("Bearer sk-agent-2");
  });

  it("creates the file when there is none, and writes JSON under a dot path", () => {
    expect(writeTemplateMcp(HERMES, server()).change).toBe("added");
    const json: AgentMcpSpec = { config: "~/.x/settings.json", format: "json", key: "mcp.servers", entry: "url-headers" };
    const { file } = writeTemplateMcp(json, server());
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      mcp: { servers: { "synap-me": { url: "https://pod.me.synap.live/mcp", headers: { Authorization: "Bearer sk-agent-1" } } } },
    });
  });

  it("never writes outside home, and refuses a config it cannot read", () => {
    expect(() => mcpConfigPath({ ...HERMES, config: "~/../etc/passwd" }, home)).toThrow(/not under your home/);
    const file = path.join(home, ".hermes", "config.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "a: [unclosed\n");
    expect(() => writeTemplateMcp(HERMES, server())).toThrow(/not valid YAML/);
    expect(fs.readFileSync(file, "utf8")).toBe("a: [unclosed\n");
  });
});

describe("spec.mcp on a template", () => {
  it("is read strictly: none is null, a malformed one throws", () => {
    expect(parseMcpSpec("x", undefined)).toBeNull();
    expect(parseMcpSpec("x", { config: "~/.x/c.yaml", format: "yaml", key: "mcp_servers" })).toEqual({
      config: "~/.x/c.yaml",
      format: "yaml",
      key: "mcp_servers",
      entry: "url-headers",
    });
    expect(() => parseMcpSpec("x", { config: "/etc/c.yaml", format: "yaml", key: "k" })).toThrow(/under ~\//);
    expect(() => parseMcpSpec("x", { config: "~/c.ini", format: "ini", key: "k" })).toThrow(/format/);
    expect(() => parseMcpSpec("x", { config: "~/c.toml", format: "toml", key: "k", entry: "url-cookie" })).toThrow(/entry/);
    expect(() => parseMcpSpec("x", { config: "~/c.yaml", format: "yaml", key: "a b" })).toThrow(/dot path/);
  });

  it("rides the template read beside its wake", () => {
    const root = path.join(home, "catalog");
    fs.mkdirSync(path.join(root, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "agents", "hermes.agent.yaml"),
      `apiVersion: synap/v1
kind: agent
meta: { slug: hermes, name: Hermes }
spec:
  harness: hermes
  worker: true
  wake: { program: hermes, args: ["chat", "-q", "{prompt}"] }
  mcp: { config: "~/.hermes/config.yaml", format: yaml, key: mcp_servers }
`
    );
    expect(readAgentTemplateWake("hermes", root)?.mcp).toEqual(HERMES);
  });

  it("agents add writes it only for a type whose catalog template declares one (the installed catalog)", () => {
    // claude-code's template declares no spec.mcp (its config is written by its own installer): nothing to do.
    expect(writeTemplateMcpFor("claude-code", "https://pod.me.synap.live", {}, "k", home)).toBeNull();
    // A type the catalog does not name: nothing to do.
    expect(writeTemplateMcpFor("acme-bot", "https://pod.me.synap.live", {}, "k", home)).toBeNull();
  });
});

describe("agents add <slug> of a catalog agent template", () => {
  it("takes the template's agent type (its harness), never a client's own type", async () => {
    const { catalogTypeForSlug } = await import("../src/lib/agent-template.js");
    const templates = [
      { slug: "hermes", types: ["hermes"] },
      { slug: "nous-hermes", types: ["hermes", "nous"] },
      { slug: "claude-code", types: ["claude-code"] },
    ];
    expect(catalogTypeForSlug("hermes", templates)).toBe("hermes");
    expect(catalogTypeForSlug("nous-hermes", templates)).toBe("hermes");
    expect(catalogTypeForSlug("claude-code", templates)).toBeUndefined();
    expect(catalogTypeForSlug("researcher", templates)).toBeUndefined();
    // The real installed catalog names hermes when it ships agent templates (the lockfile may pin one from before).
    const { resolveInstalledCatalogRoot } = await import("../src/lib/catalog-templates.js");
    const root = resolveInstalledCatalogRoot();
    expect(catalogTypeForSlug("hermes")).toBe(root && fs.existsSync(path.join(root, "agents")) ? "hermes" : undefined);
  });
});

/**
 * Codex (Dogfood B 29995a71): its template says its program reads the pod's
 * server from ~/.codex/config.toml as `url-env-headers`, so setup writes the
 * agent's OWN entry there (no key in the file) and every run is started with
 * what that entry reads. The person's own `synap` entry (OAuth, signed in as
 * the person) is never touched.
 */
describe("Codex: the agent's entry in config.toml, from its template", () => {
  const CODEX_TEMPLATE = `apiVersion: synap/v1
kind: agent
meta: { slug: codex, name: Codex }
spec:
  harness: codex
  worker: true
  wake: { program: codex, args: ["exec", "--skip-git-repo-check", "{prompt}"] }
  mcp: { config: "~/.codex/config.toml", format: toml, key: mcp_servers, entry: url-env-headers }
`;
  const KEY = "plainagentkey4242424242";
  const URL = "https://pod.me.synap.live/mcp";
  const BLOCK = [
    "[mcp_servers.synap-worker]",
    `url = "${URL}"`,
    'bearer_token_env_var = "SYNAP_MCP_KEY"',
    'env_http_headers = { X-Synap-Session = "SYNAP_MCP_SESSION", X-Synap-Process = "SYNAP_MCP_PROCESS", X-Synap-Runner = "SYNAP_MCP_RUNNER" }',
  ].join("\n");
  // The founder's own Codex config: his OAuth entry to Synap, another server, comments.
  const PERSON = [
    "# my codex",
    'model = "gpt-5-codex"',
    "",
    "[mcp_servers.synap]",
    'url = "https://mcp.synap.live/mcp"',
    "",
    "[mcp_servers.synap.tools.synap_ask]",
    'approval_mode = "approve"',
    "",
    "# the GitHub one",
    "[mcp_servers.github]",
    'url = "https://api.githubcopilot.com/mcp/"',
    'bearer_token_env_var = "GH_PAT"',
    "",
  ].join("\n");

  const codex = () => {
    const root = path.join(home, "catalog");
    fs.mkdirSync(path.join(root, "agents"), { recursive: true });
    fs.writeFileSync(path.join(root, "agents", "codex.agent.yaml"), CODEX_TEMPLATE);
    const spec = readAgentTemplateWake("codex", root)?.mcp;
    if (!spec) throw new Error("the codex fixture declares no spec.mcp");
    return spec;
  };
  const write = (spec: AgentMcpSpec) =>
    writeTemplateMcp(spec, { home, serverName: templateMcpServerName(spec, "synap-me"), url: URL, apiKey: KEY });
  const file = () => path.join(home, ".codex", "config.toml");

  it("is written from the template: its own table under the run's server name, the key's NAME only, 0600", () => {
    const spec = codex();
    expect(spec).toEqual({ config: "~/.codex/config.toml", format: "toml", key: "mcp_servers", entry: "url-env-headers" });
    expect(templateMcpServerName(spec, "synap-me")).toBe(RUN_MCP_SERVER);
    expect(write(spec)).toEqual({ file: file(), change: "added" });
    const text = fs.readFileSync(file(), "utf8");
    expect(text).toBe(`${BLOCK}\n`);
    expect(text).not.toContain(KEY);
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  });

  it("keeps the person's own entries byte for byte, and a second setup changes nothing", () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), PERSON);
    const spec = codex();
    expect(write(spec).change).toBe("added");
    const once = fs.readFileSync(file(), "utf8");
    expect(once).toBe(`${PERSON.trimEnd()}\n\n${BLOCK}\n`);
    expect(write(spec).change).toBe("unchanged");
    expect(fs.readFileSync(file(), "utf8")).toBe(once);
  });

  it("replaces a stale entry of its own in place (subtables too), the tables around it untouched", () => {
    const [head, tail] = PERSON.split("# the GitHub one\n");
    const stale = ["[mcp_servers.synap-worker]", 'url = "https://old.example/mcp"', 'http_headers = { Authorization = "Bearer old" }', "", "[mcp_servers.synap-worker.tools.x]", 'approval_mode = "approve"', "", ""].join("\n");
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), `${head}${stale}# the GitHub one\n${tail}`);
    const spec = codex();
    expect(write(spec).change).toBe("updated");
    const text = fs.readFileSync(file(), "utf8");
    expect(text).toBe(`${head}${BLOCK}\n\n# the GitHub one\n${tail}`);
    expect(text).not.toContain("old");
    expect(write(spec).change).toBe("unchanged");
  });

  it("refuses an entry of that name written another way, rather than leave the key twice; the file unchanged", () => {
    const inline = `${PERSON}[mcp_servers]\nsynap-worker = { url = "https://x/mcp" }\n`;
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), inline);
    expect(() => write(codex())).toThrow(/in a form Synap does not rewrite/);
    expect(fs.readFileSync(file(), "utf8")).toBe(inline);
  });

  it("a worker's start (re)writes only an env entry: never one that holds a key, never a template without one", () => {
    expect(ensureRunMcpEntry(HERMES, home, URL)).toBeNull();
    expect(ensureRunMcpEntry(null, home, URL)).toBeNull();
    expect(fs.existsSync(path.join(home, ".hermes"))).toBe(false);
    expect(ensureRunMcpEntry(codex(), home, URL)).toEqual({ file: file(), change: "added" });
    expect(ensureRunMcpEntry(codex(), home, URL)?.change).toBe("unchanged");
    expect(fs.readFileSync(file(), "utf8")).toBe(`${BLOCK}\n`);
  });

  it("each variable the entry names is one a run is started with, valued from the run's own headers", () => {
    const proc = "host:42:1700000000000";
    const env = runMcpEnv(runMcpConfig("https://pod.me.synap.live", KEY, "11111111-2222-4333-8444-555555555555", proc, undefined, { sessionId: "s-1", program: "codex" }));
    expect(env[MCP_ENV_VARIABLES.key]).toBe(KEY);
    expect(env[MCP_ENV_VARIABLES.headers["X-Synap-Session"]]).toBe("s-1");
    expect(env[MCP_ENV_VARIABLES.headers["X-Synap-Process"]]).toBe(proc);
    expect(env[MCP_ENV_VARIABLES.headers["X-Synap-Runner"]]).toMatch(/^synap-worker\//);
    // The names the written entry reads are exactly the ones set.
    const named = [MCP_ENV_VARIABLES.key, ...Object.values(MCP_ENV_VARIABLES.headers)];
    expect(Object.keys(env).sort()).toEqual([...named].sort());
    expect(BLOCK).toContain(`"${MCP_ENV_VARIABLES.key}"`);
    for (const [h, v] of Object.entries(MCP_ENV_VARIABLES.headers)) expect(BLOCK).toContain(`${h} = "${v}"`);
  });
});
