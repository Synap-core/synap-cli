/**
 * Connect targets — where `synap connect --target=X` can drop credentials,
 * skills, and MCP configs for each supported AI surface.
 *
 * Each target knows:
 *   - how to describe itself to the user
 *   - where its skills directory lives (if it reads Agent Skills)
 *   - where its MCP config lives (if it supports MCP)
 *   - how to render a one-shot install for the given pod + API key
 */

import { agentTemplateFor } from "./agent-template.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { openExternalUrl } from "./safe-open.js";
import type { ClientKeyFile, KeyFileFormat } from "./key-locations.js";
import chalk from "chalk";
import ora from "ora";
import prompts from "prompts";
import { log } from "../utils/logger.js";
import { isPresenceRefusal, needsYouInPodAdmin } from "./presence-refusal.js";
import {
  writeSecretFile,
  writeSecretFileNoFollow,
  ensureSecretDir,
  readClientConfig,
  writeClientConfig,
  clientConfigBackupPath,
} from "./atomic-file.js";
import { redactKey, mcpRemoteArgs, MCP_REMOTE_PACKAGE } from "./mcp-snippets.js";
import { MANAGED_MCP_URL } from "./auth.js";
import { explainPodError, agentsPageOf } from "./pod-errors.js";
import { installSkills, getDeliverableSkills } from "./skills-installer.js";
import { TARGET_KEY_MINT, takePreApprovedKey } from "./batch-approval.js";
import { agentTypeOfSurface, machineInstanceId, machineInstanceLabel } from "./machine-instance.js";
import {
  resolveHubConfig,
  resolveUserId,
  hubGet,
  hubPatch,
  HubError,
  type HubConfig,
} from "./hub-client.js";

export type TargetName =
  | "claude-code"
  | "claude-desktop"
  | "cursor"
  | "raycast"
  | "openwebui"
  | "codex"
  | "chatgpt"
  | "chatgpt-oauth"
  | "opencode"
  | "aider"
  | "windsurf"
  | "goose"
  | "zed"
  | "vscode"
  | "grok"
  | "generic";

/**
 * Result of verifying a written MCP config against the pod.
 *
 * `ok` means the client's key authenticates to `/mcp` AND the pod advertises
 * Synap tools. A bad key returns a clean JSON-RPC error (`-32600 Invalid or
 * expired API key`), never an HTTP 200 with zero tools — so both are
 * distinguishable here, which is the whole point.
 */
export interface McpVerifyResult {
  ok: boolean;
  toolCount?: number;
  error?: string;
}

/**
 * Verify that a pod's `/mcp` endpoint actually serves Synap tools for THIS key.
 *
 * Two JSON-RPC calls: `initialize` (confirms the endpoint is a Synap MCP server,
 * not a proxy default page — it checks `serverInfo.name === "synap-mcp-server"`)
 * and `tools/list` (confirms the key authenticates and sees tools).
 *
 * This is the post-install gate `synap connect` runs after writing a client
 * config. Without it, a wrong key, a workspace the agent isn't enrolled in, or
 * a pod that is up but not serving MCP all surface three steps later when the
 * user reports "it says it works but it doesn't" — which is exactly the failure
 * that motivated this. `synap mcp verify` is the manual version of the same
 * check.
 */
export async function verifyMcpConnection(
  podUrl: string,
  apiKey: string,
  opts?: { timeoutMs?: number; expectToolCount?: number }
): Promise<McpVerifyResult> {
  const podBase = podUrl.replace(/\/$/, "");
  const url = `${podBase}/mcp`;
  const timeout = opts?.timeoutMs ?? 20_000;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${apiKey}`,
  };

  // 1. initialize — is this a Synap MCP server?
  let initRes: Response;
  try {
    initRes = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "synap-cli", version: "1.0.0" },
        },
      }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    return { ok: false, error: `Could not reach pod /mcp: ${(err as Error).message}` };
  }

  if (!initRes.ok) {
    return { ok: false, error: `Pod /mcp returned HTTP ${initRes.status}` };
  }

  let initBody: { result?: { serverInfo?: { name?: string } }; error?: { message?: string } };
  try {
    initBody = (await initRes.json()) as typeof initBody;
  } catch {
    return { ok: false, error: "Pod /mcp returned a non-JSON body — is this a Synap pod?" };
  }

  if (initBody.error) {
    return { ok: false, error: `MCP initialize rejected: ${initBody.error.message ?? "unknown error"}` };
  }
  const serverName = initBody.result?.serverInfo?.name;
  if (serverName !== "synap-mcp-server") {
    return {
      ok: false,
      error: `Pod /mcp is not a Synap MCP server (serverInfo.name = ${JSON.stringify(
        serverName
      )}) — the URL may point at a proxy or a non-Synap service.`,
    };
  }

  // 2. tools/list — does this key authenticate and see tools?
  let listRes: Response;
  try {
    listRes = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    return { ok: false, error: `Could not reach pod /mcp for tools/list: ${(err as Error).message}` };
  }

  if (!listRes.ok) {
    return { ok: false, error: `Pod /mcp tools/list returned HTTP ${listRes.status}` };
  }

  let listBody: { result?: { tools?: unknown[] }; error?: { message?: string } };
  try {
    listBody = (await listRes.json()) as typeof listBody;
  } catch {
    return { ok: false, error: "Pod /mcp tools/list returned a non-JSON body." };
  }

  if (listBody.error) {
    return { ok: false, error: `MCP tools/list rejected: ${listBody.error.message ?? "unknown error"}` };
  }

  const tools = Array.isArray(listBody.result?.tools) ? listBody.result.tools : [];
  const toolCount = tools.length;
  if (toolCount === 0) {
    return {
      ok: false,
      error:
        `Pod /mcp authenticated this key but exposed ZERO tools — the key may be scoped ` +
        `to a workspace the agent isn't enrolled in, or the pod is misconfigured.`,
    };
  }

  if (opts?.expectToolCount && toolCount < opts.expectToolCount) {
    return {
      ok: false,
      error: `Pod /mcp exposed only ${toolCount} tool(s), expected at least ${opts.expectToolCount}. The connection is degraded — re-run 'synap connect'.`,
    };
  }

  return { ok: true, toolCount };
}

/** `api_keys.tool_profile` on the pod (`POST /api/hub/setup/agent` `toolProfile`). */
export type AgentKeyToolProfile = "entry" | "builder";

export interface TargetConnectionConfig {
  podUrl: string;
  apiKey: string;
  // Pinned lenses — set ONLY when the user explicitly pins (`--pin-workspace` /
  // `--pin-project`). Default is undefined = pod-wide: the agent connects across
  // the whole pod and scopes consciously per call. Workspace and project pins
  // are composable (both may be set for a client-dedicated agent).
  workspaceId?: string;
  projectId?: string;
  agentUserId?: string;
  skills?: string[]; // defaults to all three
  /**
   * Take the recommended answer instead of prompting (install mode, behaviour
   * template; governance is left to the pod default). Set by `synap init`, which connects several
   * agents in one run and must not ask the same three questions per agent.
   */
  unattended?: boolean;
}

export interface TargetInfo {
  name: TargetName;
  label: string;
  description?: string;
  supports: { skills: boolean; mcp: boolean };
  skillsDir?: () => string;
  mcpConfigPath?: () => string;
  /**
   * Where `synap connect` leaves this client's key on disk — what
   * `synap doctor` reads (one parser per format, `key-locations.ts`) and
   * `--fix` rewrites. REQUIRED, so a new target cannot ship without saying:
   * either the file + format, or why no file holds a key.
   */
  keyStore: { format: KeyFileFormat; path: () => string | null } | { none: string };
}

const CLAUDE_DESKTOP_MACOS = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Claude"
);

const CLAUDE_DESKTOP_WINDOWS = path.join(
  process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"),
  "Claude"
);

const CLAUDE_DESKTOP_LINUX = path.join(os.homedir(), ".config", "Claude");

function claudeDesktopBaseDir(): string {
  switch (process.platform) {
    case "darwin":
      return CLAUDE_DESKTOP_MACOS;
    case "win32":
      return CLAUDE_DESKTOP_WINDOWS;
    default:
      return CLAUDE_DESKTOP_LINUX;
  }
}

export const TARGETS: Record<TargetName, TargetInfo> = {
  "claude-code": {
    name: "claude-code",
    keyStore: { format: "claude-code", path: () => path.join(os.homedir(), ".claude", "settings.json") },
    label: "Claude Code",
    supports: { skills: true, mcp: true },
    skillsDir: () => path.join(os.homedir(), ".claude", "skills"),
    mcpConfigPath: () => path.join(os.homedir(), ".claude", "settings.json"),
  },
  "claude-desktop": {
    name: "claude-desktop",
    keyStore: { format: "json", path: () => path.join(claudeDesktopBaseDir(), "claude_desktop_config.json") },
    label: "Claude Desktop",
    // Claude Desktop reads Agent Skills from its app-support skills/ dir
    // (alongside claude_desktop_config.json). The "upload via claude.ai" path
    // is still valid for cross-device sync, but local drop-in works and is
    // what `synap connect` automates here. Path layout matches Claude Code's
    // `~/.claude/skills/<skill>/SKILL.md` — same `installSkills` helper.
    supports: { skills: true, mcp: true },
    mcpConfigPath: () =>
      path.join(claudeDesktopBaseDir(), "claude_desktop_config.json"),
    skillsDir: () => path.join(claudeDesktopBaseDir(), "skills"),
  },
  cursor: {
    name: "cursor",
    keyStore: { format: "json", path: () => path.join(os.homedir(), ".cursor", "mcp.json") },
    label: "Cursor",
    supports: { skills: false, mcp: true },
    mcpConfigPath: () => path.join(os.homedir(), ".cursor", "mcp.json"),
  },
  raycast: {
    name: "raycast",
    keyStore: {
      none: "Raycast keeps its MCP sign-in in its own store; the commands' key is in ~/.synap/config.json",
    },
    label: "Raycast",
    description: "Synap extension commands + the pod's MCP server in Raycast AI (HTTP, OAuth)",
    supports: { skills: false, mcp: true },
  },
  openwebui: {
    name: "openwebui",
    keyStore: { none: "registered in Open WebUI through its API — no local file" },
    label: "Open WebUI",
    description: "Register Synap as a model source and tool server in Open WebUI",
    supports: { skills: false, mcp: true },
  },
  codex: {
    name: "codex",
    keyStore: { format: "toml", path: () => path.join(os.homedir(), ".codex", "config.toml") },
    label: "OpenAI Codex",
    description: "OpenAI Codex CLI — MCP server + instructions",
    supports: { skills: true, mcp: true },
    mcpConfigPath: () => path.join(os.homedir(), ".codex", "config.toml"),
    skillsDir: () => path.join(os.homedir(), ".codex"),
  },
  chatgpt: {
    name: "chatgpt",
    keyStore: { none: "pasted into ChatGPT on the web — no local file" },
    label: "ChatGPT (API key)",
    description:
      "ChatGPT connector (web) — API-key auth to your pod's /mcp (provisions under generic surface)",
    supports: { skills: false, mcp: true },
  },
  "chatgpt-oauth": {
    name: "chatgpt-oauth",
    keyStore: { none: "OAuth through the control plane — no key" },
    label: "ChatGPT (OAuth, via Control Plane)",
    description:
      "ChatGPT connector via Synap Control Plane OAuth — multi-pod, no key to paste",
    supports: { skills: false, mcp: true },
  },
  opencode: {
    name: "opencode",
    keyStore: { format: "json", path: () => path.join(os.homedir(), ".config", "opencode", "opencode.json") },
    label: "opencode",
    description: "Synap IS as AI provider + Synap pod as MCP tools in ~/.config/opencode/opencode.json",
    supports: { skills: false, mcp: true },
  },
  aider: {
    name: "aider",
    keyStore: { none: "aider gets the Intelligence Service provider, not a pod MCP key" },
    label: "aider",
    description: "Write Synap IS as the OpenAI-compatible provider in ~/.aider.conf.yml",
    supports: { skills: false, mcp: false },
  },
  windsurf: {
    name: "windsurf",
    keyStore: { format: "json", path: () => path.join(os.homedir(), ".codeium", "windsurf", "mcp_config.json") },
    label: "Windsurf",
    description: "Codeium Windsurf editor — MCP config at ~/.codeium/windsurf/mcp_config.json",
    supports: { skills: false, mcp: true },
    mcpConfigPath: () => path.join(os.homedir(), ".codeium", "windsurf", "mcp_config.json"),
  },
  goose: {
    name: "goose",
    keyStore: { format: "yaml-goose", path: () => path.join(os.homedir(), ".config", "goose", "config.yaml") },
    label: "Goose",
    description: "Block's AI agent — MCP extension in ~/.config/goose/config.yaml",
    supports: { skills: false, mcp: true },
  },
  zed: {
    name: "zed",
    keyStore: { format: "jsonc", path: () => zedSettingsPath() },
    label: "Zed",
    description: "Zed editor — context_servers entry in Zed settings.json (via mcp-remote)",
    supports: { skills: false, mcp: true },
  },
  vscode: {
    name: "vscode",
    keyStore: { format: "json", path: () => path.join(vsCodeUserDataDir(), "mcp.json") },
    label: "VS Code (Kilo Code / Cline / Continue / Copilot)",
    description: "VS Code native MCP — one config read by Kilo Code, Cline, Continue, and Copilot",
    supports: { skills: false, mcp: true },
  },
  grok: {
    name: "grok",
    keyStore: { format: "toml", path: () => path.join(os.homedir(), ".grok", "config.toml") },
    label: "Grok (Grok Build TUI)",
    description:
      "xAI Grok Build — provisions an agent key and writes [mcp_servers.*] into ~/.grok/config.toml",
    supports: { skills: false, mcp: true },
    mcpConfigPath: () => path.join(os.homedir(), ".grok", "config.toml"),
  },
  generic: {
    name: "generic",
    keyStore: { none: "printed for you to paste — no file the CLI writes" },
    label: "Generic MCP Client",
    description: "Output MCP connection config for any MCP-compatible client",
    supports: { skills: false, mcp: true },
  },
};

/**
 * Every client file that may hold a key, for `synap doctor` — DERIVED from
 * `TARGETS[*].keyStore`, never a second hand list. The surface is the CLI's
 * key slot name (`agentKeysByPod.<surface>`), which is the target name.
 */
export function clientKeyFiles(): ClientKeyFile[] {
  const out: ClientKeyFile[] = [];
  for (const t of Object.values(TARGETS)) {
    if ("none" in t.keyStore) continue;
    const file = t.keyStore.path();
    if (file) out.push({ surface: t.name, tool: t.label, file, format: t.keyStore.format });
  }
  return out;
}

export function isTargetName(value: string): value is TargetName {
  // Own keys only: `"constructor" in TARGETS` is true.
  return Object.prototype.hasOwnProperty.call(TARGETS, value);
}

// ─── Workspace helpers ────────────────────────────────────────────────────────

// Shape used by agent-template context generation. Agents are pod-wide now, so
// the connect flow no longer fetches/provisions per-agent workspaces — these
// stay typed for the (now always-empty) context inputs.
interface WorkspaceItem { id: string; name: string; role?: string }

/**
 * Build the pod's /mcp URL with optional scope lenses:
 *   ?workspaceId= — workspace lens (an app-lens of a project)
 *   ?projectId=   — project focus lens (orthogonal; narrows every tool call)
 * Both are opt-in and compose. Omitting both = pod-wide.
 */
export function buildMcpUrl(
  podUrl: string,
  workspaceId?: string,
  projectId?: string
): string {
  const podBase = podUrl.replace(/\/$/, "");
  const params = new URLSearchParams();
  if (workspaceId) params.set("workspaceId", workspaceId);
  if (projectId) params.set("projectId", projectId);
  const qs = params.toString();
  return qs ? `${podBase}/mcp?${qs}` : `${podBase}/mcp`;
}

/**
 * Shared preamble for MCP surface installers: provision a dedicated agent key
 * and resolve the scoped MCP URL.
 */
async function prepareMcpSurface(
  cfg: TargetConnectionConfig,
  agentType: string,
  opts?: { idempotent?: boolean; toolProfile?: AgentKeyToolProfile }
): Promise<{ effectiveApiKey: string; agentUserId: string; mcpUrl: string }> {
  // Idempotent by default: `synap connect` is re-runnable. Without it, every
  // connect mints a NEW inactive key + a fresh approval request on the pod,
  // even for a surface that is already connected — which is why the pod admin
  // site keeps showing "validate this proposal" on every reconnect. The pod
  // returns `alreadyValid` for an existing key; we recover the plaintext from
  // local storage and reuse it, rotating only on positive invalidation.
  const { hubApiKey: effectiveApiKey, agentUserId } = await provisionAgentKey(
    cfg.podUrl,
    cfg.apiKey,
    agentType,
    { idempotent: opts?.idempotent ?? true, toolProfile: opts?.toolProfile }
  );
  return { effectiveApiKey, agentUserId, mcpUrl: buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId) };
}

// ─── Agent context configuration ──────────────────────────────────────────────

export async function configureAgentContext(
  podUrl: string,
  apiKey: string,
  agentType: string,
  agentUserId: string,
  info?: TargetInfo,
  opts?: { prompt?: boolean }
): Promise<void> {
  const { AGENT_TEMPLATES, getTemplate } = await import("./agent-templates.js");

  log.blank();
  log.heading("Configure your agent");
  // Agent scope model (mirrors the user model): an agent is a POD-WIDE actor —
  // it is NOT bound to a workspace. Its memory is automatic (the user/global/work
  // lanes), so there's no "memory workspace" to pick. It acts through its person's membership;
  // focus is a runtime lens (a project), not a
  // setup-time workspace choice. So the only thing to configure is the template.
  log.dim("This agent is pod-wide. Its memory is automatic — nothing to scope here. Just pick a behaviour template.");

  // No memory/product workspace prompts anymore — the agent is global by default.
  const memoryWorkspace: WorkspaceItem | undefined = undefined;
  const productWorkspaces: WorkspaceItem[] = [];

  // ── Template ──────────────────────────────────────────────────────────────
  log.blank();
  log.info(chalk.bold("Agent template"));
  log.dim("The template sets the agent's default behaviour and routing rules.");
  log.blank();

  // Non-interactive callers (bridge-setup, pods/init provisioning, `agents
  // create`) still get a routing file — just with the MINIMAL default template,
  // since there's no TTY to prompt on.
  let templateId: string | undefined;
  if (process.stdin.isTTY && opts?.prompt !== false) {
    ({ templateId } = await prompts({
      type: "select",
      name: "templateId",
      message: "Pick a template:",
      choices: AGENT_TEMPLATES.map((t) => ({
        title: `${t.label}  ${chalk.dim(t.description)}`,
        value: t.id,
      })),
    }));
  }

  const template = getTemplate(templateId as string);

  // ── Generate and write CONTEXT.md ─────────────────────────────────────────
  const content = template.generateContext({
    agentType,
    podUrl,
    memoryWorkspace,
    productWorkspaces,
  });

  // Clear any stale per-agent workspace routing from older connects. The agent
  // is pod-wide now: capture/recall default to the active workspace / pod-wide,
  // not a pre-pinned "memory" or "product" workspace.
  const { setAgentWorkspaceRouting } = await import("./pod.js");
  setAgentWorkspaceRouting({ memoryWorkspaceId: undefined, productWorkspaceIds: [] });

  // Per-pod: connecting a second pod must not erase the first pod's context.
  // The aggregate (`<agentType>.md`, CONTEXT.md) names every connected pod.
  const { writePodContext } = await import("./pod-context.js");
  const { aggregatePath: globalContextPath, aggregate } = writePodContext(agentType, podUrl, content);

  // For skills-capable surfaces, also write alongside SKILL.md
  const skillsDir = info?.skillsDir?.();
  if (skillsDir) {
    const synapSkillDir = path.join(skillsDir, "synap");
    if (!fs.existsSync(synapSkillDir)) fs.mkdirSync(synapSkillDir, { recursive: true });
    writeSecretFile(path.join(synapSkillDir, "CONTEXT.md"), aggregate, { mode: 0o600 });
    log.success(`Agent context written to ${synapSkillDir}/CONTEXT.md`);
  } else {
    log.success(`Agent context written to ${globalContextPath}`);
    log.dim("For MCP-only surfaces the context is available as a reference; load it manually if needed.");
  }

  // Summary
  log.blank();
  log.info(`  Template     ${chalk.bold(template.label)}`);
  log.info(`  Scope        ${chalk.bold("pod-wide")} ${chalk.dim("· memory is automatic · focus a project at runtime")}`);
  log.blank();
}

export function listTargets(): void {
  log.heading("Supported targets");
  for (const t of Object.values(TARGETS)) {
    const caps: string[] = [];
    if (t.supports.skills) caps.push("skills");
    if (t.supports.mcp) caps.push("mcp");
    log.info(`${chalk.bold(t.name.padEnd(16))} ${t.label}  ${chalk.dim(`(${caps.join(", ") || "—"})`)}`);
  }
}

/**
 * Run the install flow for a target. Returns true on success.
 * Throws only on unexpected errors — recoverable failures are logged + return false.
 */
export async function installForTarget(
  target: TargetName,
  cfg: TargetConnectionConfig,
  opts?: { verify?: boolean }
): Promise<boolean> {
  const info = TARGETS[target];
  if (!info) {
    log.error(`Unknown target: ${target}`);
    return false;
  }

  log.heading(`Installing for ${info.label}`);

  let result: boolean;
  switch (target) {
    case "claude-code":   result = await installClaudeCode(info, cfg); break;
    case "claude-desktop": result = await installClaudeDesktop(info, cfg); break;
    case "cursor":        result = await installCursor(info, cfg); break;
    case "raycast":       result = await installRaycast(cfg); break;
    case "openwebui":     result = await installOpenWebUI(cfg); break;
    case "codex":         result = await installCodex(info, cfg); break;
    case "chatgpt":       result = await installChatGpt(cfg); break;
    case "chatgpt-oauth": result = await installChatGptOAuth(cfg); break;
    case "opencode":      result = await installOpencode(cfg); break;
    case "aider":         result = await installAider(cfg); break;
    case "windsurf":      result = await installWindsurf(info, cfg); break;
    case "goose":         result = await installGoose(cfg); break;
    case "zed":           result = await installZed(cfg); break;
    case "vscode":        result = await installVSCode(cfg); break;
    case "grok":          result = await installGrok(info, cfg); break;
    case "generic":       result = await installGeneric(cfg); break;
  }

  // Post-install: agent context wizard for MCP targets. Skip Raycast — its AI
  // reads the pod's MCP instructions; CONTEXT.md has no Raycast consumer.
  if (result && info.supports.mcp && target !== "generic" && target !== "raycast") {
    const { getSurfaceAgentKey } = await import("./pod.js");
    const saved = getSurfaceAgentKey(target as import("./pod.js").SurfaceName);
    const agentUserId = saved?.agentUserId ?? "";
    try {
      await configureAgentContext(cfg.podUrl, cfg.apiKey, target, agentUserId, info, {
        prompt: !cfg.unattended,
      });
    } catch (err) {
      log.warn(`Agent context wizard failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── Post-install verify (the missing gate) ────────────────────────────────
  // The config is written and the agent key is stored — but until this point
  // nothing has checked that the client will actually load Synap tools. A key
  // scoped to a workspace the agent isn't enrolled in, a pod that is up but not
  // serving MCP, or a config the client ignores all surface three steps later
  // when the user reports "it says it works but it doesn't". Verify against the
  // pod's /mcp with the AGENT key (the one the client will use), not the human
  // profile key — those are different identities and only one is in the config.
  if (result && info.supports.mcp && opts?.verify !== false) {
    const { getSurfaceAgentKey } = await import("./pod.js");
    const saved = getSurfaceAgentKey(target as import("./pod.js").SurfaceName, cfg.podUrl);
    const verifyKey = saved?.hubApiKey ?? cfg.apiKey;
    const verifySpinner = ora(`Verifying ${info.label} can reach Synap…`).start();
    try {
      const v = await verifyMcpConnection(cfg.podUrl, verifyKey, { timeoutMs: 20_000 });
      if (v.ok) {
        verifySpinner.succeed(
          `${info.label} verified — ${v.toolCount} Synap tool(s) reachable at ${cfg.podUrl}/mcp`
        );
      } else {
        verifySpinner.warn(`${info.label} install completed but verification FAILED.`);
        log.warn(`  ${v.error}`);
        log.dim(
          `  The client config was written, but the agent key couldn't reach Synap. ` +
          `Re-run 'synap connect --target=${target}' after fixing it.`
        );
      }
    } catch (err) {
      verifySpinner.warn(`${info.label} verification errored.`);
      log.warn(`  ${(err as Error).message}`);
    }
  }

  return result;
}

// ─── Claude Code ─────────────────────────────────────────────────────────────

async function installClaudeCode(
  info: TargetInfo,
  cfg: TargetConnectionConfig
): Promise<boolean> {
  // ── What to install? ────────────────────────────────────────────────────
  // Claude Code is a CLI-first agent: it reads/writes Synap via `synap` shell
  // commands (capture, recall, search, create, etc.) — not via MCP tool calls.
  // Skills give it Synap knowledge; the agent key lets it call the CLI directly.
  // MCP is available as an opt-in for users who prefer the tool-call interface.
  const { mode } = cfg.unattended ? { mode: "both" } : await prompts({
    type: "select",
    name: "mode",
    message: "What do you want to install?",
    choices: [
      {
        title: "MCP + Skills + agent key  (recommended)",
        description: "MCP tools are always present (ambient) so the AI knows Synap on every session; skills + CLI add the rich power-user path",
        value: "both",
      },
      {
        title: "MCP server only",
        description: "Ambient tool-call interface only — skip skills and CLI setup. Best for non-terminal clients",
        value: "mcp",
      },
      {
        title: "Skills + agent key (no MCP)",
        description: "CLI-driven only — Synap is known only when the skill is loaded. Lighter, but not ambient",
        value: "skills",
      },
    ],
    initial: 0,
  });
  if (!mode) return false;

  // ── Skills ──────────────────────────────────────────────────────────────
  if (mode === "both" || mode === "skills") {
    const dir = info.skillsDir?.();
    if (dir) {
      const installed = await installSkills({
        destDir: dir,
        skills: cfg.skills ?? getDeliverableSkills(),
      });
      if (installed) {
        log.success(`Skills installed to ~/.claude/skills/`);
      }
    }
  }

  // ── Agent key + optional MCP ─────────────────────────────────────────────
  // writeClaudeCodeEnv always provisions the agent key and writes env vars.
  // writeMcp=true additionally registers the mcpServers entry.
  if (mode === "both" || mode === "mcp") {
    await writeClaudeCodeEnv(cfg);
    log.success("Agent key provisioned and MCP server registered in ~/.claude/settings.json");
  } else {
    await writeClaudeCodeEnv(cfg, { writeMcp: false });
    log.success("Agent key provisioned and pod env vars written to ~/.claude/settings.json");
    log.dim("Claude Code will use `synap` CLI commands to read/write the pod.");
  }

  log.blank();
  log.success("Claude Code configured.");
  log.dim("Open a new Claude Code window to pick up the updated env vars.");
  return true;
}

/**
 * Fetch the pod's accessible workspaces and prompt the user to pick one for
 * MCP URL scoping. Falls back silently to the workspaceId already in cfg
 * if the fetch fails or the user skips.
 */
export async function resolveWorkspaceId(cfg: TargetConnectionConfig): Promise<string | undefined> {
  let workspaceList: Array<{ id: string; name: string }> = [];
  const wsSpinner = ora("Fetching workspaces...").start();
  try {
    const res = await fetch(`${cfg.podUrl.replace(/\/$/, "")}/api/hub/workspaces`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
    });
    if (res.ok) {
      const body = await res.json() as { workspaces?: Array<{ id: string; name: string }> };
      workspaceList = body.workspaces ?? [];
      wsSpinner.succeed(`Found ${workspaceList.length} workspace(s).`);
    } else {
      wsSpinner.warn(`Could not fetch workspaces (HTTP ${res.status}) — proceeding without scoping.`);
    }
  } catch (err) {
    wsSpinner.warn(`Could not reach pod to fetch workspaces: ${(err as Error).message}`);
  }

  // Single workspace or no workspaces — no need to prompt
  if (workspaceList.length <= 1) {
    return workspaceList[0]?.id ?? cfg.workspaceId;
  }

  log.blank();
  log.info(`Found ${workspaceList.length} workspaces on this pod.`);
  log.dim("Pinning a workspace scopes the MCP so Claude Code sees only that workspace.");

  const defaultIdx = cfg.workspaceId
    ? workspaceList.findIndex((w) => w.id === cfg.workspaceId)
    : -1;

  const { selected } = await prompts({
    type: "select",
    name: "selected",
    message: "Scope MCP to one workspace?",
    choices: [
      { title: chalk.dim("All workspaces (no scoping)"), value: "" },
      ...workspaceList.map((w) => ({
        title: `${chalk.bold(w.name)}  ${chalk.dim(w.id)}`,
        value: w.id,
      })),
    ],
    initial: defaultIdx >= 0 ? defaultIdx + 1 : 0, // +1 because "All" is first
  });

  return (selected as string | undefined) || undefined;
}

/**
 * Write (or update) Synap env vars AND optionally the MCP server entry in ~/.claude/settings.json.
 * Called both by installClaudeCode and by `synap pods use` to propagate switches.
 *
 * Claude Code reads mcpServers natively from settings.json using the HTTP transport
 * format: { url, headers }. The URL optionally carries ?workspaceId= so all tool
 * calls are pre-scoped to one workspace without the model having to pass it.
 *
 * @param writeMcp — set false to skip the mcpServers entry (skills-only installs)
 */
/**
 * May connecting `target` rewrite Claude Code's `env` pod? Yes when it is a
 * deliberate switch, when `env` names no pod yet, when it already names this
 * pod (a key refresh), or when this pod is Claude Code's default in
 * `~/.synap/config.json` (`surfaces["claude-code"]`, else `activePod`).
 * Otherwise `keep` is the pod `env` stays on.
 */
export function claudeCodeEnvOwner(o: {
  current: string | undefined;
  target: string;
  defaultPod: string | undefined;
  makeDefault: boolean;
}): { keep?: string } {
  const same = (a: string | undefined) => !!a && a.replace(/\/+$/, "") === o.target.replace(/\/+$/, "");
  if (o.makeDefault || !o.current || same(o.current) || same(o.defaultPod)) return {};
  return { keep: o.current };
}

export async function writeClaudeCodeEnv(
  cfg: Pick<TargetConnectionConfig, "podUrl" | "apiKey" | "workspaceId" | "projectId" | "agentUserId" | "unattended">,
  {
    writeMcp = true,
    makeDefault = false,
  }: {
    writeMcp?: boolean;
    /** A deliberate switch (`synap pods use`): this pod becomes Claude Code's pod whatever it had. */
    makeDefault?: boolean;
  } = {}
): Promise<void> {
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  const settingsDir = path.dirname(settingsPath);

  // Throws when the file exists but cannot be parsed: an unreadable
  // settings.json is never rewritten as `{}` (it holds every hook, permission
  // and env the person set).
  const settings = readClientConfig(settingsPath);

  // ── Resolve human user ID and provision an agent-owned API key ──────────
  // SYNAP_USER_ID = human user (for entity attribution)
  // SYNAP_HUB_API_KEY = agent-owned key (identity encoded in the key itself)
  const podBase = cfg.podUrl.replace(/\/$/, "");
  let effectiveApiKey = cfg.apiKey;

  // Resolve human user ID, then provision an agent-owned key.
  // Both steps are required — fail loudly if either is unreachable.
  const meRes = await fetch(`${podBase}/api/hub/users/me`, {
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    signal: AbortSignal.timeout(30000),
  });
  if (!meRes.ok) {
    if (meRes.status === 401)
      throw new Error(credentialError("claude-code", 401, await meRes.text().catch(() => ""), cfg.podUrl));
    throw new Error(`Could not reach pod at ${cfg.podUrl} (HTTP ${meRes.status}). Check your pod URL and API key.`);
  }
  const me = await meRes.json() as { id?: string; scopes?: string[] };
  if (!me.id) throw new Error("/api/hub/users/me returned no user ID — is the pod running?");

  // ONE door for the key: `provisionAgentKey` takes a key approved with this
  // computer (device flow), resumes a request already filed from here, reuses
  // the stored live key, or files a new request — with this computer's
  // instance label — and WAITS for its approval. It never returns a pending
  // key. (This function used to POST /setup/agent itself and wrote the still-
  // pending key into every config — the 2026-10-12 incident.)
  const provisioned = await provisionAgentKey(cfg.podUrl, cfg.apiKey, "claude-code", {
    idempotent: true,
    surfaceName: "claude-code",
    fallbackCandidate: (settings.env as Record<string, string> | undefined)?.["SYNAP_HUB_API_KEY"],
  });
  effectiveApiKey = provisioned.hubApiKey;
  const agentSetup = { agentUserId: provisioned.agentUserId, alreadyValid: provisioned.reused };

  // The last gate before ANY file is written: the pod must not say this key is
  // pending, revoked, expired or unknown. A refused key changes nothing here.
  const { assertKeyWritable } = await import("./key-state.js");
  await assertKeyWritable(cfg.podUrl, effectiveApiKey);

  // Persist the provisioned key to agentKeys["claude-code"] so SYNAP_AGENT=claude-code
  // works in CLI sessions outside of this env (e.g. terminal, not just inside Claude Code).
  const { setSurfaceAgentKey: saveSurfaceKey } = await import("./pod.js");
  saveSurfaceKey("claude-code", { hubApiKey: effectiveApiKey, agentUserId: agentSetup.agentUserId ?? "", podUrl: cfg.podUrl });

  // Set per-agent governance — read before write, so it never overwrites a
  // choice. Unattended (`synap init`) writes NOTHING: a new agent follows the
  // POD default ("reversible writes act", founder 2026-09-28). Interactive
  // `synap connect` still offers the presets, and only for an agent nobody
  // configured.
  if (agentSetup.agentUserId && !cfg.unattended) {
    await ensureAgentGovernance(cfg, agentSetup.agentUserId, undefined, {
      onlyIfUnset: true,
      knownAgent: !!agentSetup.alreadyValid,
    });
  }

  const env = (settings.env ?? {}) as Record<string, string>;
  // `env` is Claude Code's ONE pod, for every session on this computer, and
  // Claude Code re-reads it while they run. Connecting a second pod must not
  // take it over (23 Dec 2026: adding a test pod moved every open session,
  // and its deploy hook, onto that pod while the default stayed `perso`).
  const { getSurfacePod } = await import("./pod.js");
  const owner = claudeCodeEnvOwner({
    current: env["SYNAP_POD_URL"],
    target: cfg.podUrl,
    defaultPod: getSurfacePod("claude-code")?.podUrl,
    makeDefault,
  });
  if (owner.keep) {
    log.info(
      `Claude Code keeps ${owner.keep} as its pod; ${cfg.podUrl} gets its own MCP server. To make it Claude Code's pod: synap pods use <name>.`
    );
    if (writeMcp) {
      registerClaudeCodeMcp(
        buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId),
        effectiveApiKey,
        mcpServerNameFromPodUrl(cfg.podUrl)
      );
    }
    return;
  }
  env["SYNAP_POD_URL"] = cfg.podUrl;
  env["SYNAP_HUB_API_KEY"] = effectiveApiKey;
  env["SYNAP_USER_ID"] = me.id;
  delete env["SYNAP_AGENT_USER_ID"];
  if (cfg.workspaceId) env["SYNAP_WORKSPACE_ID"] = cfg.workspaceId;
  else delete env["SYNAP_WORKSPACE_ID"];
  if (cfg.projectId) env["SYNAP_PROJECT_ID"] = cfg.projectId;
  else delete env["SYNAP_PROJECT_ID"];
  if (me.scopes?.length) env["SYNAP_KEY_SCOPES"] = me.scopes.join(",");
  settings.env = env;

  // ── Clean up the dead settings.json mcpServers entry ─────────────────────
  // Claude Code does NOT load MCP servers from ~/.claude/settings.json — they
  // live in the `claude mcp` registry (~/.claude.json, user scope). A `synap`
  // entry written here by older CLI versions is inert (confirmed: `claude mcp
  // list` never showed it). Strip it so the only source of truth is the registry.
  if (settings.mcpServers && typeof settings.mcpServers === "object") {
    delete (settings.mcpServers as Record<string, unknown>)["synap"];
    if (Object.keys(settings.mcpServers as Record<string, unknown>).length === 0)
      delete settings.mcpServers;
  }

  if (!fs.existsSync(settingsDir)) {
    fs.mkdirSync(settingsDir, { recursive: true });
  }
  writeClientConfig(settingsPath, settings);

  // ── Register the MCP server where Claude Code actually reads it ───────────
  // The official `claude mcp add` writes to the user-scope registry that
  // `claude mcp list` + the runtime consult — unlike settings.json mcpServers,
  // which Claude Code ignores. This is what makes a relaunch actually load the
  // synap tools.
  if (writeMcp) {
    const mcpUrl = buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId);
    const serverName = mcpServerNameFromPodUrl(cfg.podUrl);
    registerClaudeCodeMcp(mcpUrl, effectiveApiKey, serverName);
  }
}

/** Where `synap connect` keeps the MCP keys it hands to Claude Code (0700). */
function mcpKeyDir(): string {
  return path.join(os.homedir(), ".synap", "mcp-keys");
}

function safeServerFileName(serverName: string): string {
  return serverName.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * Write the bridge's key to `~/.synap/mcp-keys/<server>.key` (0600, never
 * following a planted link) and return its path: the bridge is registered with
 * `SYNAP_MCP_API_KEY_FILE=<path>`, so no command line or MCP config carries the key.
 */
export function writeMcpKeyFile(serverName: string, apiKey: string): string {
  const dir = mcpKeyDir();
  ensureSecretDir(dir);
  const file = path.join(dir, `${safeServerFileName(serverName)}.key`);
  writeSecretFileNoFollow(file, `${apiKey}\n`);
  return file;
}

/**
 * Register the Synap MCP server with Claude Code via the official CLI, into the
 * user-scope registry (`claude mcp list` truth). Idempotent: drops any prior
 * entry first (legacy `"synap"` and the pod-derived name). Best-effort: if the
 * `claude` binary isn't on PATH, prints the exact command to run by hand
 * rather than failing the whole connect.
 *
 * Server name is pod-derived (`mcpServerNameFromPodUrl`) so multi-pod setups
 * (perso + team) do not overwrite each other — same pattern as Grok/Cursor.
 */
export function registerClaudeCodeMcp(mcpUrl: string, apiKey: string, serverName: string): void {
  const header = `Authorization: Bearer ${apiKey}`;
  const bridge = claudeCodeMcpTransport() === "bridge";
  const invocation = bridge ? resolveBridgeInvocation() : null;
  const bridgeCommand = invocation ? synapBridgeCommand(mcpUrl, invocation) : [];
  // The bridge reads its key from a 0600 file, never from argv: `claude mcp add
  // -e KEY=<value>` put the key in the command line of the `claude` child (any
  // `ps` prints it) and in the bridge's own environment, which macOS `pgrep -fl`
  // shows for a process that renames itself (finding 27c553bf).
  const keyFile = bridge ? writeMcpKeyFile(serverName, apiKey) : null;
  try {
    // Remove legacy single-name entry and any prior pod-derived name.
    for (const name of new Set(["synap", serverName])) {
      try {
        execFileSync("claude", ["mcp", "remove", name], { stdio: "ignore" });
      } catch {
        /* no prior entry — fine */
      }
    }
    execFileSync(
      "claude",
      bridge
        ? // Stdio: Claude Code hands a stdio server its own session id, which
          // the bridge forwards — see lib/mcp-bridge.ts. Only the key FILE's
          // path rides in the server's env.
          // `-e` is variadic in Claude Code's CLI: the server name must come
          // BEFORE it, or `-e` swallows it as an env var.
          ["mcp", "add", "--scope", "user", serverName, "-e", `SYNAP_MCP_API_KEY_FILE=${keyFile}`, "--", ...bridgeCommand]
        : ["mcp", "add", "--transport", "http", serverName, mcpUrl, "--header", header, "--scope", "user"],
      { stdio: "ignore" }
    );
    log.success(
      `MCP server '${serverName}' registered with Claude Code (\`claude mcp add\`, user scope${bridge ? ", via the synap stdio bridge" : ""}). Relaunch Claude Code to load the tools.`
    );
    const note = invocation && bridgeInvocationNote(invocation);
    if (note) log.dim(note);
    if (serverName !== "synap") {
      log.dim(
        "Multi-pod: connect each profile separately — server names are derived from the pod host so they don't overwrite:"
      );
      log.dim("  synap connect --target=claude-code --name=perso");
      log.dim("  synap connect --target=claude-code --name=team");
    }
  } catch {
    // Never print the key (terminal scrollback / shell history). The bridge
    // form names the 0600 key file already written above. Claude Code expands
    // ${VAR} in an http header at launch, so the http form names an env var;
    // the key itself goes to a 0600 file the user sources.
    try {
      log.dim(
        `Could not run \`claude mcp add\` (is the claude CLI on PATH?). The '${serverName}' MCP server may now be UNREGISTERED in Claude Code. Register it by hand (the key is in a 0600 file, not on this screen):`
      );
      if (keyFile) {
        log.dim(`  claude mcp add --scope user ${serverName} -e SYNAP_MCP_API_KEY_FILE=${shellQuote(keyFile)} -- ${bridgeCommand.map(shellQuote).join(" ")}`);
      } else {
        const envFile = path.join(mcpKeyDir(), `${safeServerFileName(serverName)}.env`);
        ensureSecretDir(path.dirname(envFile));
        writeSecretFile(envFile, `export SYNAP_MCP_KEY='${apiKey}'\n`);
        log.dim(`  source ${envFile}`);
        log.dim(`  claude mcp add --transport http ${serverName} ${mcpUrl} --header 'Authorization: Bearer \${SYNAP_MCP_KEY}' --scope user`);
      }
    } catch {
      log.dim("Could not run `claude mcp add` (is the claude CLI on PATH?) and could not save the key file — run `synap mcp url` instead.");
    }
  }
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_\-./:=@]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * How Claude Code reaches the pod's MCP: `"http"` (direct) or `"bridge"` (the
 * synap stdio bridge, which tells the pod which Claude Code conversation each
 * call comes from, so work can be reopened in it). Stored in Claude Code's own
 * settings env (`SYNAP_MCP_TRANSPORT`), which `writeClaudeCodeEnv` merges, so a
 * re-connect or `synap pods use` keeps the choice. Default: http.
 */
export function claudeCodeMcpTransport(): "http" | "bridge" {
  try {
    const settings = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf-8")
    ) as { env?: Record<string, string> };
    return settings.env?.["SYNAP_MCP_TRANSPORT"] === "bridge" ? "bridge" : "http";
  } catch {
    return "http";
  }
}

/**
 * Switch Claude Code's MCP transport and re-register the server with the key
 * and pod `writeClaudeCodeEnv` already stored. Returns the server name, or
 * null when Claude Code was never connected (nothing to switch).
 */
export function setClaudeCodeMcpTransport(transport: "http" | "bridge"): string | null {
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  // Missing → `{}` → no stored pod → null. Unreadable → throws (never rewritten).
  const settings = readClientConfig(settingsPath);
  const env = (settings.env ?? {}) as Record<string, string>;
  const podUrl = env["SYNAP_POD_URL"];
  const apiKey = env["SYNAP_HUB_API_KEY"];
  if (!podUrl || !apiKey) return null;
  if (transport === "bridge") env["SYNAP_MCP_TRANSPORT"] = "bridge";
  else delete env["SYNAP_MCP_TRANSPORT"];
  settings.env = env;
  writeClientConfig(settingsPath, settings);
  const serverName = mcpServerNameFromPodUrl(podUrl);
  registerClaudeCodeMcp(
    buildMcpUrl(podUrl, env["SYNAP_WORKSPACE_ID"], env["SYNAP_PROJECT_ID"]),
    apiKey,
    serverName
  );
  return serverName;
}

/**
 * Which copy of the CLI is running, and the entry Claude Code should spawn for
 * the bridge. The one running `use-bridge` is the one known to have the
 * bridge (a `synap` on PATH may be an older install without it), so it is
 * named by absolute path, with one rule on WHICH path:
 *
 *   installed — an npm install (`npm i -g @synap-core/cli`): the bin npm put
 *               on PATH (`<prefix>/bin/synap`), never its resolved target, so
 *               the next `npm i -g` is what the bridge runs, with no
 *               re-registration.
 *   linked    — the same bin, but the install is a link to a source checkout
 *               (`npm link`): registered the same way, and said.
 *   checkout  — run straight from a checkout build (`node …/dist/index.js`):
 *               kept, and said, since nothing installed is running.
 *   npx       — a throwaway `npx` copy, whose cache path can vanish: the
 *               `synap` on PATH.
 *
 * Until 2026-11-02 every case registered the resolved path, so a global
 * install that was an `npm link` wrote the checkout's `dist/index.js` into
 * `~/.claude.json`, and the bridge followed that checkout from then on.
 */
export interface BridgeInvocation {
  kind: "installed" | "linked" | "checkout" | "npx";
  /** argv for Claude Code to spawn, before `mcp bridge …`. */
  command: string[];
  /** Where the code actually runs from (the resolved entry). */
  realEntry?: string;
}

export function resolveBridgeInvocation(
  self: string | undefined = process.argv[1],
  execPath: string = process.execPath
): BridgeInvocation {
  const nm = `${path.sep}node_modules${path.sep}`;
  if (!self || self.includes(`${path.sep}_npx${path.sep}`)) return { kind: "npx", command: ["synap"] };
  const entry = path.resolve(self);
  const realEntry = fs.realpathSync(entry);
  const isLink = fs.lstatSync(entry).isSymbolicLink();
  if (!isLink && !entry.includes(nm)) return { kind: "checkout", command: [execPath, realEntry], realEntry };
  // Run through the package path (`<prefix>/lib/node_modules/@synap-core/cli/dist/index.js`):
  // the bin npm installed next to it, when it leads to this same entry.
  let installed = entry;
  const pkgDir = `${nm}@synap-core${path.sep}cli${path.sep}`;
  const at = entry.lastIndexOf(pkgDir);
  if (!isLink && at >= 0) {
    const prefix = entry.slice(0, at);
    const bins = [
      path.join(path.dirname(prefix), "bin", "synap"), // global: <prefix>/lib/node_modules → <prefix>/bin
      path.join(prefix, "node_modules", ".bin", "synap"), // local: <dir>/node_modules → <dir>/node_modules/.bin
    ];
    for (const bin of bins) {
      try {
        if (fs.realpathSync(bin) === realEntry) {
          installed = bin;
          break;
        }
      } catch {
        /* no such bin — try the next */
      }
    }
  }
  return { kind: realEntry.includes(nm) ? "installed" : "linked", command: [execPath, installed], realEntry };
}

/** The command Claude Code spawns for the bridge (see `resolveBridgeInvocation`). */
function synapBridgeCommand(mcpUrl: string, invocation: BridgeInvocation): string[] {
  return [...invocation.command, "mcp", "bridge", "--url", mcpUrl];
}

/** One line on what the bridge runs, when it is not an installed release. */
export function bridgeInvocationNote(invocation: BridgeInvocation): string | null {
  const install = "To run a release instead: `npm install -g @synap-core/cli@next`, then `synap mcp use-bridge`.";
  if (invocation.kind === "checkout") {
    return `The MCP bridge runs this checkout build (${invocation.realEntry}), not an installed CLI. ${install}`;
  }
  if (invocation.kind === "linked") {
    return `The MCP bridge runs the installed \`synap\` (${invocation.command[1]}), which is a link to a checkout (${invocation.realEntry}). ${install}`;
  }
  return null;
}

// ─── Agent key provisioning helper ──────────────────────────────────────────

/**
 * The error for a failed agent-key provision: one line saying what happened
 * and the one next step, from the ONE code-to-text map (`pod-errors.ts`).
 * "Reconnect" only on a 401 (the saved key is invalid, expired or revoked):
 * for a 400 or a 403 a reconnect only mints another computer key, which
 * cannot help. The pod's raw JSON is never shown.
 */
export function credentialError(
  agentType: string,
  status: number,
  body: string,
  podUrl?: string,
  opts: { asPerson?: boolean } = {}
): string {
  const known = isTargetName(agentType);
  // A type an installed agent template names (hermes, …) is an AI program on
  // a computer, never a custom agent: the pod refuses it only when it does
  // not know that template yet.
  const engineTemplate = !known && agentTemplateFor(agentType) !== null;
  // "Grok (Grok Build TUI)" → "Grok": the name is said up to three times.
  const label = known ? TARGETS[agentType].label.replace(/\s*\(.*\)$/, "") : agentType;
  const { line, next } = explainPodError({
    status,
    body,
    client: agentType,
    clientLabel: label,
    knownClient: known,
    podUrl,
    asPerson: opts.asPerson,
    engineTemplate,
  });
  return `Could not connect ${label}. ${line}\n${next}`;
}

/** Open an http(s) URL in the browser — argv only, never a shell (`safe-open.ts`). */
export function openBrowserUrl(url: string): void {
  openExternalUrl(url);
}

/** The pod answered a key mint with something unusable (e.g. no agent id). */
export class AgentKeyMintError extends Error {
  constructor(
    readonly agentType: string,
    message: string
  ) {
    super(message);
    this.name = "AgentKeyMintError";
  }
}

/**
 * What the pod did with a role asked of an agent (`/setup/agent`'s `role`,
 * backend 0530, a mirror): `worn` given now, `already` it had it, `proposed`
 * a request the person approves (`reviewUrl` to hand them), `on_approval`
 * given with the pending connection once the person approves it,
 * `not_wearable` the person cannot give it, nothing changed.
 */
export interface SetupAgentRoleAnswer {
  slug: string;
  label: string | null;
  state: "worn" | "already" | "proposed" | "on_approval" | "not_wearable";
  proposalId?: string;
  reviewUrl?: string;
}

const ROLE_ANSWER_STATES: ReadonlySet<string> = new Set(["worn", "already", "proposed", "on_approval", "not_wearable"]);

/** The pod's `role` answer, or undefined when it said none (or something unreadable). Pure. */
export function readRoleAnswer(raw: unknown): SetupAgentRoleAnswer | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.slug !== "string" || typeof r.state !== "string" || !ROLE_ANSWER_STATES.has(r.state)) return undefined;
  return {
    slug: r.slug,
    label: typeof r.label === "string" ? r.label : null,
    state: r.state as SetupAgentRoleAnswer["state"],
    ...(typeof r.proposalId === "string" ? { proposalId: r.proposalId } : {}),
    ...(typeof r.reviewUrl === "string" ? { reviewUrl: r.reviewUrl } : {}),
  };
}

/**
 * Provision an agent-owned API key for the given surface via POST /api/hub/setup/agent.
 * When requireApproval is true the key is created inactive; the user must approve in the
 * browser before this function returns.
 * Throws on failure — callers must not silently fall back to a human key.
 *
 * @param surfaceName  The CLI surface name (e.g. "chatgpt", "codex") — used for
 *                     idempotent key lookup in local storage. If omitted, `agentType`
 *                     is used. This handles the case where the pod's agentType
 *                     differs from the CLI surface (e.g. ChatGPT provisions under
 *                     "generic" but the CLI surface is "chatgpt").
 */
export async function provisionAgentKey(
  podUrl: string,
  humanApiKey: string,
  agentType: string,
  {
    requireApproval = true,
    idempotent = false,
    surfaceName,
    deferApproval = false,
    instanceId,
    fallbackCandidate,
    toolProfile,
    job,
    asPerson = false,
    wearJob = false,
  }: {
    requireApproval?: boolean;
    idempotent?: boolean;
    surfaceName?: string;
    /**
     * Return a pending key WITHOUT opening its review page or waiting — the
     * caller approves several at once (`batch-approval.ts`, V1 D5).
     */
    deferApproval?: boolean;
    /**
     * This computer's instance label (`machine-instance.ts`). Approving the
     * key then replaces only THIS computer's earlier key, never another
     * computer's. Defaults to the machine-derived label for the surface.
     */
    instanceId?: string;
    /** Another place this surface's key may be stored (a client's own config), tried when the CLI config has none. */
    fallbackCandidate?: string;
    /**
     * The MCP tool surface a NEWLY minted key lists (`entry` = the 9 essential
     * tools, more loaded on demand; `builder` = every tool). Omitted: the pod's
     * default (a first key `entry`, a re-mint keeps the agent's surface). A
     * live key reused by `idempotent` keeps whatever it lists.
     */
    toolProfile?: AgentKeyToolProfile;
    /**
     * The agent's JOB (0395): `role` its slug, `roleLabel` its name. Sent only
     * when set, and only to a pod that knows jobs: the caller checks the pod's
     * mark first (`pod-features.ts`), since an older pod ignores both and
     * would mint for the engine's PLAIN agent.
     */
    job?: { role: string; roleLabel?: string };
    /**
     * Ask for the agent AS THE PERSON (W3, the pod's `asPerson`): a custom
     * agent type a computer's key cannot create by itself. The pod files the
     * same pending key + `agent/connect` request, which the person approves
     * with a proof of presence; the agent then acts for them (never pod-wide).
     * An older pod ignores the flag and refuses the custom type.
     */
    asPerson?: boolean;
    /**
     * The `job` is WORN by the engine's agent already on this computer (0530,
     * `role-agent.ts`). The role must reach the pod, so no shortcut returns
     * before the POST (a pre-approved key, a recorded request now active); a
     * recorded request still waiting is refused, never filed twice. And the
     * agent's live key is never replaced: when the pod holds one this OS user
     * cannot reuse, this refuses instead of minting (a fresh mint revokes it).
     */
    wearJob?: boolean;
  } = {}
): Promise<{
  hubApiKey: string;
  agentUserId: string;
  reused: boolean;
  /** The new key's id on the pod, when the pod named it (a key that waited for approval). */
  keyId?: string;
  /** Set only with `deferApproval`: the key is minted but not yet approved. */
  pending?: { pendingToken: string; reviewUrl: string };
  /** What the pod did with the `job` asked (0530); absent when it said nothing. */
  role?: SetupAgentRoleAnswer;
}> {
  // `synap init` already minted — and the person approved — this key in one
  // step with the others (`approveAgentKeysAtOnce`): hand it over, mint nothing.
  // Not when a job is worn: that key never carried the role to the pod.
  if (!deferApproval && !wearJob) {
    const pre = takePreApprovedKey(agentType);
    if (pre) return { ...pre, reused: false };
  }
  const surface = surfaceName ?? agentType;
  const instance = instanceId ?? machineInstanceId(surface);
  const template = agentTemplateFor(agentType);
  const podBase = podUrl.replace(/\/$/, "");
  const pod = await import("./pod.js");
  // Once this computer is enrolled on the pod, an AI program here is minted
  // with the COMPUTER's key, whoever called: the pod reads the computer from
  // the minting key, so the agent lands on this computer. A person's key
  // makes an agent with no computer (26 Nov 2026: one such agent's key ended
  // up in Claude Code's settings beside this computer's own agent).
  const binding = await import("./agent-binding.js");
  const computer = asPerson ? null : binding.enrolledComputerFor(podUrl, agentType, pod.listPodProfiles());
  const mintingKey = computer?.computerKey ?? humanApiKey;

  // A request already filed from this computer is RESUMED, never filed again:
  // one approval, one key (2026-10-12: three orphaned requests in one evening).
  const recorded = pod.getPendingAgentKey(surface, podUrl);
  // A recorded request that went live, when a job is worn: still asked below
  // (idempotent), with its key the one to reuse, so the role reaches the pod.
  let liveRecorded: typeof recorded = null;
  if (recorded) {
    const { classifyRecordedPending } = await import("./key-approval.js");
    const now = await classifyRecordedPending(recorded);
    if (now.kind === "active") {
      pod.clearPendingAgentKey(surface, podUrl);
      if (!wearJob) {
        return { hubApiKey: recorded.hubApiKey, agentUserId: recorded.agentUserId, reused: true, keyId: recorded.keyId };
      }
      liveRecorded = recorded;
    } else if (now.kind === "pending" || now.kind === "unknown") {
      if (wearJob) {
        // A second request would be a second connection for the person to
        // approve: the one waiting is settled first.
        const link = now.state.approvalUrl ?? recorded.approvalUrl;
        throw new Error(
          `A connection of ${agentType} from this computer is waiting for your approval${link ? ` (${link})` : ""}: ` +
            `approve it, then run this again. No second request was filed.`
        );
      }
      if (deferApproval) {
        return {
          hubApiKey: recorded.hubApiKey,
          agentUserId: recorded.agentUserId,
          reused: true,
          pending: { pendingToken: recorded.keyId, reviewUrl: now.state.approvalUrl ?? recorded.approvalUrl },
        };
      }
      await awaitApprovalOrThrow({
        podUrl,
        humanApiKey,
        agentType,
        surface,
        hubApiKey: recorded.hubApiKey,
        pendingToken: recorded.keyId,
        approvalUrl: now.state.approvalUrl ?? recorded.approvalUrl,
        asPerson,
      });
      return { hubApiKey: recorded.hubApiKey, agentUserId: recorded.agentUserId, reused: true, keyId: recorded.keyId };
    } else {
      pod.clearPendingAgentKey(surface, podUrl); // dead: file a fresh request below
    }
  }

  // `idempotent: true` reuses the pod's existing valid key for this agentType
  // instead of minting a fresh one + revoking the old — required by callers whose
  // running process holds a long-lived key (e.g. `bridge-setup`), so re-running
  // setup doesn't break a live bridge. Default false preserves the mint-fresh
  // behavior every other caller (connect / pods / init) already relied on.
  let res: Response;
  try {
    res = await fetch(`${podBase}/api/hub/setup/agent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mintingKey}`,
      },
      // instanceLabel: this computer's name, so the connection reads
      // "Claude Code on <computer>" wherever the person decides about it.
      body: JSON.stringify({
        agentType,
        idempotent,
        requireApproval,
        instanceId: instance,
        instanceLabel: machineInstanceLabel(),
        ...(toolProfile ? { toolProfile } : {}),
        ...(job ? { role: job.role, ...(job.roleLabel ? { roleLabel: job.roleLabel } : {}) } : {}),
        // The agent template this type is an instance of (D9), from the
        // installed catalog: the pod applies it with the SAME approval that
        // connects the agent. An older pod ignores it; none found = none sent.
        ...(template ? { template } : {}),
        ...(asPerson ? { asPerson: true } : {}),
      }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw new Error(
      `Could not reach pod to provision agent key for ${agentType}: ${(err as Error).message}\n` +
      `Ensure the pod is reachable and try again.`
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(credentialError(agentType, res.status, text, podUrl, { asPerson }));
  }
  const body = await res.json() as {
    hubApiKey?: string;
    agentUserId?: string;
    requiresApproval?: boolean;
    pendingToken?: string;
    reviewUrl?: string;
    alreadyValid?: boolean;
    role?: unknown;
  };
  const role = readRoleAnswer(body.role);
  const withRole = role ? { role } : {};
  // Idempotent-reuse response: the pod already has a valid key for this agentType
  // and returns { alreadyValid: true } WITHOUT a hubApiKey — the plaintext exists
  // only at mint time and is never recoverable from the stored hash.
  //
  // The whole POINT of idempotent reuse is to NOT rotate: a live service (e.g. the
  // Discord bridge) holds the plaintext in its .env and would 401 on every request
  // until redeployed if we minted a fresh key + revoked the old one. So on reuse we
  // recover the plaintext from LOCAL storage (where the last successful provision
  // saved it), verify it still resolves to this agent, and hand it back untouched —
  // no rotation, no redeploy. We mint fresh ONLY when no valid local key exists
  // (e.g. a brand-new machine). This generalizes the claude-code self-heal.
  // A worn job is answered `alreadyValid` even without `idempotent` (0530).
  if (!body.hubApiKey && body.alreadyValid && (idempotent || wearJob)) {
    // Use surfaceName for local storage lookup if provided; otherwise agentType.
    // This handles cases where pod agentType ≠ CLI surface (e.g. ChatGPT uses
    // "generic" but CLI surface is "chatgpt").
    const stored = pod.getSurfaceAgentKey(surface as import("./pod.js").SurfaceName);
    // The request that just went live is the newest key for this instance.
    const candidate = liveRecorded?.hubApiKey ?? stored?.hubApiKey ?? fallbackCandidate;
    const expectedAgentUserId = body.agentUserId ?? liveRecorded?.agentUserId ?? stored?.agentUserId;
    const candidateKeyId = liveRecorded && candidate === liveRecorded.hubApiKey ? { keyId: liveRecorded.keyId } : {};
    // On an enrolled computer a key is reused only when its agent runs HERE:
    // the same user id alone also matches an agent with no computer, or a key
    // copied from another computer (26 Nov 2026). The pod not saying (older
    // pod, unreachable) keeps today's rule.
    const candidateHost =
      candidate && computer
        ? binding.hostOf(await binding.readKeyPrincipal(podUrl, candidate), await binding.computerIdOf(podUrl, computer))
        : "unknown";
    if (candidate && expectedAgentUserId && (candidateHost === "here" || candidateHost === "unknown")) {
      // auth/status returns the KEY's owner userId (the agent's, for agent keys).
      const verify = await fetch(`${podBase}/api/hub/auth/status`, {
        headers: { Authorization: `Bearer ${candidate}` },
        signal: AbortSignal.timeout(30000),
      }).catch(() => null);
      // Rotate ONLY on POSITIVE invalidation. A transient failure (network blip,
      // timeout, 5xx) must NOT trigger a rotate — that would revoke the live
      // service's working key and 401 it until redeploy, the exact harm this
      // reuse path exists to avoid. So:
      //   • ok + userId matches   → reuse (definitely valid)
      //   • 401/403               → key is dead → rotate
      //   • ok + userId MISMATCH  → wrong identity → rotate
      //   • unreachable / 5xx / ambiguous → reuse as-is (a blip ≠ a dead key)
      if (verify?.ok) {
        const st = (await verify.json().catch(() => ({}))) as { userId?: string };
        if (st.userId === expectedAgentUserId) {
          return { hubApiKey: candidate, agentUserId: expectedAgentUserId, reused: true, ...candidateKeyId, ...withRole };
        }
        // userId mismatch → fall through to rotate (positive invalidation).
      } else if (verify && (verify.status === 401 || verify.status === 403)) {
        // Pod actively rejected the key → dead → fall through to rotate.
      } else {
        // Unreachable or ambiguous (5xx/timeout) — do not revoke a probably-live
        // key on a transient pod hiccup. Reuse; the operator will notice a real
        // 401 later and can force a fresh provision.
        return { hubApiKey: candidate, agentUserId: expectedAgentUserId, reused: true, ...candidateKeyId, ...withRole };
      }
    }
    if (wearJob) {
      // The rotate below would mint a key for the engine's agent and revoke
      // the one it runs on here. The person reconnects it on purpose instead.
      throw new Error(
        `${agentType} on this computer already has a live key on ${new URL(podBase).host}, and this OS user holds no working copy of it; ` +
          `a new key would replace it, so none was minted.${roleAnswerNote(role)} ` +
          `Run \`synap connect ${agentType}\` first, then run this again.`
      );
    }
    // No candidate, OR positive invalidation above — rotate (mint fresh, revoke
    // old). The caller MUST persist + redeploy the new key. idempotent:false can't
    // re-enter this branch (the server gates alreadyValid on idempotent===true).
    return provisionAgentKey(podUrl, humanApiKey, agentType, {
      requireApproval,
      idempotent: false,
      surfaceName,
      deferApproval,
      instanceId: instance,
      toolProfile,
      job,
      asPerson,
    });
  }
  if (!body.hubApiKey) {
    throw new Error(
      `setup/agent succeeded but returned no hubApiKey for ${agentType}. ` +
      `This is a server-side bug — check the pod logs.`
    );
  }
  if (body.requiresApproval && body.pendingToken && body.reviewUrl) {
    // The pre-approved key is handed to an installer that scopes
    // by this id: an empty one would connect an agent the pod cannot name.
    if (!body.agentUserId) {
      throw new AgentKeyMintError(agentType, `The pod minted a ${agentType} key but named no agent for it.`);
    }
    // Recorded BEFORE any wait: an interrupted or timed-out wait resumes this
    // same request next time instead of filing another.
    pod.setPendingAgentKey(surface, {
      hubApiKey: body.hubApiKey,
      agentUserId: body.agentUserId,
      podUrl,
      keyId: body.pendingToken,
      approvalUrl: body.reviewUrl,
      instanceId: instance,
      createdAt: new Date().toISOString(),
    });
    if (deferApproval) {
      return {
        hubApiKey: body.hubApiKey,
        agentUserId: body.agentUserId,
        reused: false,
        pending: { pendingToken: body.pendingToken, reviewUrl: body.reviewUrl },
        ...withRole,
      };
    }
    await awaitApprovalOrThrow({
      podUrl,
      humanApiKey,
      agentType,
      surface,
      hubApiKey: body.hubApiKey,
      pendingToken: body.pendingToken,
      approvalUrl: body.reviewUrl,
      asPerson,
    });
    log.success(`  Approved! Writing ${agentType} agent key.`);
    return { hubApiKey: body.hubApiKey, agentUserId: body.agentUserId, reused: false, keyId: body.pendingToken, ...withRole };
  }
  // Minted live (no approval asked). Still never hand out a key the pod says
  // is unusable — callers write what this returns into configs.
  if (!deferApproval) {
    const { assertKeyWritable } = await import("./key-state.js");
    await assertKeyWritable(podUrl, body.hubApiKey);
  }
  return { hubApiKey: body.hubApiKey, agentUserId: body.agentUserId ?? "", reused: false, ...withRole };
}

/** One sentence on what the pod already did with a role, for a refusal that follows it ("" when it said nothing). */
function roleAnswerNote(role: SetupAgentRoleAnswer | undefined): string {
  if (!role) return "";
  const name = role.label ?? role.slug;
  switch (role.state) {
    case "worn":
    case "already":
      return ` The pod says it is also ${name}.`;
    case "proposed":
    case "on_approval":
      return ` The pod asked you to let it also be ${name}${role.reviewUrl ? ` (${role.reviewUrl})` : ""}.`;
    case "not_wearable":
      return ` The pod does not let it be ${name}.`;
  }
}

/**
 * Open the approval page and wait for THIS pending key to go live. Approved →
 * the recorded request is cleared. Rejected → cleared, and a plain error.
 * Timed out → the request stays recorded and `AgentKeyAwaitingApprovalError`
 * names the link and the resume command: nothing is written anywhere.
 */
async function awaitApprovalOrThrow(args: {
  podUrl: string;
  humanApiKey: string;
  agentType: string;
  surface: string;
  hubApiKey: string;
  pendingToken: string;
  approvalUrl: string;
  asPerson?: boolean;
}): Promise<void> {
  const { waitForKeyLive, openAndWait, AgentKeyAwaitingApprovalError } = await import("./key-approval.js");
  const pod = await import("./pod.js");
  if (args.asPerson) {
    // The pod asks the person to prove it is them for this one (W3): say so
    // before the wait, so the tap on the phone is not a surprise.
    log.info(
      `\n  ${args.agentType} will act for you, so approving it asks you to confirm it is you ` +
        `(Face ID, Touch ID or a passkey). Approve it on Relay, on your phone, or at the link below.`
    );
  }
  const outcome = await openAndWait(
    args.agentType,
    args.approvalUrl,
    args.podUrl,
    () =>
      waitForKeyLive({
        podUrl: args.podUrl,
        pendingKey: args.hubApiKey,
        pendingToken: args.pendingToken,
        humanApiKey: args.humanApiKey,
      }),
    openBrowserUrl
  );
  if (outcome === "approved") {
    pod.clearPendingAgentKey(args.surface, args.podUrl);
    return;
  }
  if (outcome === "rejected") {
    pod.clearPendingAgentKey(args.surface, args.podUrl);
    throw new Error(
      `The ${args.agentType} connection was declined on the pod. Run connect again to ask again.`
    );
  }
  throw new AgentKeyAwaitingApprovalError(args.agentType, args.approvalUrl);
}

// ─── Claude Desktop ──────────────────────────────────────────────────────────

async function installClaudeDesktop(
  info: TargetInfo,
  cfg: TargetConnectionConfig
): Promise<boolean> {
  const mcpPath = info.mcpConfigPath?.();
  if (!mcpPath) return false;

  // Claude Desktop's claude_desktop_config.json is STDIO-ONLY — the HTTP
  // `{ url, headers }` format is silently ignored. We write a stdio bridge
  // via the community-maintained `mcp-remote` npm package, which translates
  // stdio MCP messages into HTTPS calls against the pod's /mcp endpoint.
  //
  // Reference: https://www.npmjs.com/package/mcp-remote
  const { hubApiKey: effectiveApiKey, agentUserId } = await provisionAgentKey(
    cfg.podUrl,
    cfg.apiKey,
    "claude-desktop",
    { idempotent: true }
  );
  const { setSurfaceAgentKey: saveDesktopKey } = await import("./pod.js");
  saveDesktopKey("claude-desktop", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });
  const desktopMcpUrl = buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId);
  // Pod-derived name so connecting a SECOND pod adds an entry instead of
  // overwriting the first (same rule as Claude Code / Cursor / Grok).
  const desktopServerName = mcpServerNameFromPodUrl(cfg.podUrl);
  writeMcpServerEntry(mcpPath, desktopServerName, {
    command: "npx",
    // The header value rides in env (this file is 0600), never in the
    // mcp-remote process's argv where any local `ps` can read it.
    args: mcpRemoteArgs(desktopMcpUrl),
    env: { SYNAP_AUTH: `Bearer ${effectiveApiKey}` },
  });
  if (desktopServerName !== "synap") removeMcpServerEntry(mcpPath, "synap");

  log.blank();
  log.success(
    `MCP server 'synap' added to ${path.relative(os.homedir(), mcpPath)}`,
  );
  log.dim(
    "The entry uses 'npx mcp-remote' as a stdio bridge — Claude Desktop spawns it.",
  );

  // Drop the three synap skill packages directly into Claude Desktop's
  // app-support skills/ dir. Same on-disk layout as Claude Code
  // (skills/<name>/SKILL.md), discovered on app launch.
  const skillsDir = info.skillsDir?.();
  if (skillsDir) {
    const installed = await installSkills({
      destDir: skillsDir,
      skills: cfg.skills ?? getDeliverableSkills(),
    });
    if (installed) {
      log.success(
        `Synap skills installed to ${path.relative(os.homedir(), skillsDir)}/ (${(cfg.skills ?? getDeliverableSkills()).join(", ")})`,
      );
    } else {
      log.warn(
        "Skill install reported no files written — verify ~/Library/Application Support/Claude/skills/ exists after relaunch.",
      );
    }
  }

  log.blank();
  log.info("Next steps:");
  log.dim("  1. Fully quit Claude Desktop (Cmd+Q), then relaunch.");
  log.dim("  2. Look for the MCP tools icon under the input box — 'synap' should appear.");
  log.dim("  3. Skills auto-load on launch from the app-support skills/ dir.");
  log.dim("  4. If tools don't load, check ~/Library/Logs/Claude/mcp*.log");
  log.blank();
  log.dim(
    "Tip: to sync skills across devices via your Claude account, also upload them at https://claude.ai → Settings → Skills.",
  );

  return true;
}

// ─── Cursor ──────────────────────────────────────────────────────────────────

async function installCursor(
  info: TargetInfo,
  cfg: TargetConnectionConfig
): Promise<boolean> {
  const mcpPath = info.mcpConfigPath?.();
  if (!mcpPath) return false;

  const mint = TARGET_KEY_MINT.cursor!;
  const { hubApiKey: effectiveApiKey, agentUserId } = await provisionAgentKey(
    cfg.podUrl,
    cfg.apiKey,
    mint.agentType,
    { idempotent: mint.idempotent }
  );
  const { setSurfaceAgentKey: saveCursorKey } = await import("./pod.js");
  saveCursorKey("cursor", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });
  const cursorMcpUrl = buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId);
  // Pod-derived name so multi-pod connects don't overwrite each other (peer of Grok).
  const serverName = mcpServerNameFromPodUrl(cfg.podUrl);
  writeMcpServerEntry(mcpPath, serverName, {
    url: cursorMcpUrl,
    headers: { Authorization: `Bearer ${effectiveApiKey}` },
  });
  // Drop legacy single-name entry when we wrote a pod-qualified name, so reconnects
  // don't leave a stale "synap" next to "synap-thearch".
  if (serverName !== "synap") {
    removeMcpServerEntry(mcpPath, "synap");
  }

  log.blank();
  log.success(`MCP server '${serverName}' added to ${path.relative(os.homedir(), mcpPath)}`);
  if (cfg.workspaceId) log.dim(`Scoped to workspace: ${cfg.workspaceId}`);
  if (serverName !== "synap") {
    log.dim(
      "Multi-pod: connect each profile separately — server names are derived from the pod host so they don't overwrite:"
    );
    log.dim("  synap connect --target=cursor --name=perso");
    log.dim("  synap connect --target=cursor --name=team");
  }
  log.dim("Restart Cursor. The synap tool set will appear in agent mode.");
  log.blank();
  log.info("Cursor reads Claude-format skills from ~/.claude/skills/ too.");
  log.dim("Run `synap connect --target=claude-code` additionally to install skills.");
  return true;
}

// ─── Raycast ─────────────────────────────────────────────────────────────────

/**
 * Raycast has two halves (decision B1, 2026-10-21):
 *   - the Synap extension's native COMMANDS (search, capture, review…) call Hub
 *     REST with a dedicated `raycast` agent key, read from ~/.synap/config.json;
 *   - Raycast AI talks to the pod's own MCP server over HTTP (Streamable HTTP),
 *     signed in with OAuth, or with that same agent key in a header as the
 *     fallback. The extension ships no AI tools of its own any more.
 *
 * Raycast keeps its MCP servers in its own store, filled through its "Install
 * MCP Server" form; its file format for an HTTP server is not documented, so we
 * print the form's fields rather than write a guessed shape into Raycast's
 * config. The key is never printed: the fallback header lives in a 0600 file.
 */
async function installRaycast(cfg: TargetConnectionConfig): Promise<boolean> {
  const { setActiveWorkspaceId, clearActiveWorkspaceId } = await import("./pod.js");
  if (cfg.workspaceId) {
    setActiveWorkspaceId(cfg.workspaceId);
  } else {
    clearActiveWorkspaceId();
  }

  // A key minted here lists the 9-tool starter set on /mcp and loads more on
  // demand (`entry`); an existing live key is reused as it is.
  const { effectiveApiKey, agentUserId, mcpUrl } = await prepareMcpSurface(cfg, "raycast", {
    toolProfile: "entry",
  });
  const { setSurfaceAgentKey } = await import("./pod.js");
  setSurfaceAgentKey("raycast", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });
  const { writeMcpSnippetFiles } = await import("./mcp-snippets.js");
  const files = writeMcpSnippetFiles(mcpUrl, effectiveApiKey, agentUserId);

  log.success("Raycast agent key stored for the Synap extension's commands.");
  log.dim(`   Pod: ${cfg.podUrl}`);
  log.dim(`   Scope: ${cfg.workspaceId ? `workspace ${cfg.workspaceId}` : "all workspaces (pod-wide)"}`);
  log.blank();

  const serverName = mcpServerNameFromPodUrl(cfg.podUrl);
  log.info("Add Synap to Raycast AI (one time, Raycast Pro):");
  log.dim("  1. In Raycast, run “Install MCP Server”.");
  log.dim(`  2. Name: ${serverName}   Transport: HTTP   URL: ${mcpUrl}`);
  log.dim("  3. Authentication: OAuth → Dynamic → Sign In, then approve on your pod's consent page.");
  log.dim("     Fallback, if Sign In fails: no OAuth; add the HTTP header");
  log.dim(`     Authorization: Bearer ${redactKey(effectiveApiKey)}   (full value: ${files.jsonFile}, 0600)`);
  log.dim("  4. Press “Install MCP Server” (⌘↵). In Raycast AI, mention the server and ask anything.");
  log.blank();
  log.dim("Raycast AI starts with the 9 essential Synap tools; it loads more when a task needs them.");
  return true;
}

// ─── Open WebUI ──────────────────────────────────────────────────────────────

async function installOpenWebUI(cfg: TargetConnectionConfig): Promise<boolean> {
  const mcpUrl = buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId);
  const podHost = new URL(cfg.podUrl).host;

  log.info("Open WebUI connects to Synap in two ways:");
  log.blank();
  log.info("1. Model source (configured by Eve at install time):");
  log.dim(`   Base URL: http://${podHost}/v1`);
  log.blank();
  log.info("2. MCP tool server:");
  log.dim("   Admin → Tools → Add Tool Server");
  log.dim(`   URL:     ${mcpUrl}`);
  log.dim(`   Header:  Authorization: Bearer <key — saved in ~/.synap/openwebui-mcp.json (0600)>`);
  log.blank();

  const synapDir = path.join(os.homedir(), ".synap");
  ensureSecretDir(synapDir);

  const refFile = path.join(synapDir, "openwebui-mcp.json");
  const refData = {
    modelSource: { baseUrl: `http://${podHost}/v1` },
    mcpToolServer: {
      url: mcpUrl,
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
    },
  };
  writeSecretFile(refFile, JSON.stringify(refData, null, 2) + "\n", { mode: 0o600 });

  log.success(`Connection details saved to ~/.synap/openwebui-mcp.json`);
  return true;
}

// ─── ChatGPT (web) ───────────────────────────────────────────────────────────

/**
 * ChatGPT connects to Synap in TWO ways. This target wires the API-key path
 * (the one the CLI can automate) and documents the OAuth path.
 *
 * API key: ChatGPT's "Add custom connector" accepts a URL + an
 * `Authorization: Bearer <key>` header. That is the pod's standard MCP form,
 * so the connection is the same one every other target uses — just pointed at
 * the pod directly.
 *
 * OAuth: ChatGPT also supports OAuth (no header field). The pod's /mcp is
 * Bearer-only, so OAuth for a SINGLE pod isn't available — it lives on the
 * Control Plane (`https://mcp.synap.live`), which is an OAuth MCP server
 * exposing `list_pods` / `connect_pod` / 14 proxied `pod__*` tools. That path
 * is multi-pod and managed; `synap mcp connect-claude` prints it for
 * claude.ai, and the same URL works for ChatGPT's OAuth connector.
 *
 * Agent type: the pod only mints keys for known surface agent types
 * (`SURFACE_AGENT_TYPE_REQUIRED`), so a ChatGpt agent provisions under
 * "generic" — a dedicated identity, never the human profile key.
 */
async function installChatGpt(cfg: TargetConnectionConfig): Promise<boolean> {
  // ChatGPT provisions under agentType "generic" (not a known surface type),
  // so we store under surface name "chatgpt" for the user-facing CLI.
  // The pod's SURFACE_AGENT_TYPE_REQUIRED guard allows "generic" but not "chatgpt".
  // For idempotent reuse: pass surfaceName="chatgpt" so the local lookup finds
  // the stored key, while the pod call uses agentType="generic".
  const { hubApiKey: effectiveApiKey, agentUserId } = await provisionAgentKey(
    cfg.podUrl,
    cfg.apiKey,
    agentTypeOfSurface("chatgpt"),
    { idempotent: true, surfaceName: "chatgpt" }
  );
  const { setSurfaceAgentKey } = await import("./pod.js");
  setSurfaceAgentKey("chatgpt", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });
  const mcpUrl = buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId);

  const synapDir = path.join(os.homedir(), ".synap");
  ensureSecretDir(synapDir);

  const refFile = path.join(synapDir, "chatgpt-mcp.json");
  const refData = {
    mcpToolServer: {
      url: mcpUrl,
      headers: { Authorization: `Bearer ${effectiveApiKey}` },
    },
    oauthAlternative: {
      url: MANAGED_MCP_URL,
      note:
        "ChatGPT OAuth connector (no header field). Multi-pod: list_pods, " +
        "connect_pod, then proxied pod__* tools. Same URL as claude.ai.",
    },
  };
  writeSecretFile(refFile, JSON.stringify(refData, null, 2) + "\n", { mode: 0o600 });

  log.heading("Connecting ChatGPT → " + cfg.podUrl);
  log.blank();
  log.info("Path 1 — API key (this CLI can wire it):");
  log.blank();
  log.info("  ChatGPT → Settings → Connectors → Add custom connector");
  log.info(`  Name:     Synap`);
  log.info(`  URL:      ${mcpUrl}`);
  log.info(`  Auth:     API key`);
  log.info(`  API key:  ${redactKey(effectiveApiKey)}  (full key: ~/.synap/chatgpt-mcp.json, 0600)`);
  log.blank();
  log.dim(
    "  ChatGPT shows the key field inline — paste it there. If your build only " +
    "shows URL + a header, set Authorization: Bearer <key>."
  );
  log.blank();
  log.info("Path 2 — OAuth (multi-pod, no key to paste):");
  log.blank();
  log.info("  ChatGPT → Settings → Connectors → Add custom connector");
  log.info(`  URL:     ${MANAGED_MCP_URL}`);
  log.info("  Auth:    OAuth (leave API key blank)");
  log.blank();
  log.dim(
    "  After OAuth, ask ChatGPT to 'list my Synap pods' (list_pods) and connect " +
    "one (connect_pod). Same flow as claude.ai — see `synap mcp connect-claude`."
  );
  log.blank();
  log.success(`Connection details saved to ~/.synap/chatgpt-mcp.json`);
  log.dim("ChatGPT caches connectors per workspace — remove and re-add if you switch pods.");
  return true;
}

// ─── ChatGPT (web) — OAuth via Control Plane ──────────────────────────────────

/**
 * ChatGPT OAuth via the Control Plane — same URL as claude.ai.
 *
 * The CP's `/mcp` endpoint is OAuth-only (ES256 access tokens, RFC 9728
 * `WWW-Authenticate` discovery). This path is MULTI-POD: after OAuth, the
 * user sees `list_pods` → `connect_pod` to pick a pod, then gets 14 proxied
 * `pod__*` tools. No API key is pasted; the CP stores an encrypted grant.
 *
 * Use this when:
 *   - You have multiple pods and want to switch between them in ChatGPT
 *   - You prefer OAuth over API-key auth
 *   - You want the managed CP proxy (revoke in one place, no pod restarts)
 */
async function installChatGptOAuth(cfg: TargetConnectionConfig): Promise<boolean> {
  // Use the CP origin from the pod (or managed fallback)
  const { deriveCpOrigin } = await import("../commands/mcp.js");
  const { cpOrigin } = deriveCpOrigin(cfg.podUrl);
  const url = `${cpOrigin.replace(/\/$/, "")}/mcp`;

  log.heading("Connecting ChatGPT (OAuth) via Control Plane");
  log.blank();
  log.info("This uses the SAME OAuth URL as claude.ai — the CP is the single broker.");
  log.blank();
  log.info("ChatGPT → Settings → Connectors → Add custom connector");
  log.info(`  Name:  Synap (Control Plane)`);
  log.info(`  URL:   ${url}`);
  log.info(`  Auth:  OAuth (leave API key blank)`);
  log.blank();
  log.info("After connecting, ask ChatGPT to:");
  log.info("  1. 'list my Synap pods' (list_pods)");
  log.info("  2. 'connect pod <your-pod>' (connect_pod)");
  log.blank();
  log.dim(`Your Synap account keeps an encrypted grant. To revoke it: ${agentsPageOf(cfg.podUrl)}.`);
  log.blank();
  log.dim("See `synap mcp connect-claude` for the identical claude.ai flow.");

  // Save a reference file for the user
  const synapDir = path.join(os.homedir(), ".synap");
  ensureSecretDir(synapDir);
  const refFile = path.join(synapDir, "chatgpt-oauth.json");
  const refData = {
    oauthUrl: url,
    note: "ChatGPT OAuth connector via Synap Control Plane. Multi-pod: list_pods, connect_pod, then proxied pod__* tools.",
  };
  writeSecretFile(refFile, JSON.stringify(refData, null, 2) + "\n", { mode: 0o600 });
  log.success(`Connection details saved to ~/.synap/chatgpt-oauth.json`);
  return true;
}

// ─── Windsurf ────────────────────────────────────────────────────────────────

async function installWindsurf(
  info: TargetInfo,
  cfg: TargetConnectionConfig
): Promise<boolean> {
  const configPath = info.mcpConfigPath?.() ?? path.join(os.homedir(), ".codeium", "windsurf", "mcp_config.json");
  const { effectiveApiKey, agentUserId, mcpUrl } = await prepareMcpSurface(cfg, "windsurf");

  // Pod-derived name — a second pod must not overwrite the first.
  const windsurfServerName = mcpServerNameFromPodUrl(cfg.podUrl);
  writeMcpServerEntry(configPath, windsurfServerName, { url: mcpUrl, headers: { Authorization: `Bearer ${effectiveApiKey}` } });
  if (windsurfServerName !== "synap") removeMcpServerEntry(configPath, "synap");

  const { setSurfaceAgentKey: save } = await import("./pod.js");
  save("windsurf", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });

  log.success(`Windsurf MCP config updated: ${configPath}`);
  log.dim("Restart Windsurf to pick up the new MCP server.");
  return true;
}

// ─── Goose ───────────────────────────────────────────────────────────────────

async function installGoose(cfg: TargetConnectionConfig): Promise<boolean> {
  const configDir = path.join(os.homedir(), ".config", "goose");
  const configPath = path.join(configDir, "config.yaml");

  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });

  const { effectiveApiKey, agentUserId, mcpUrl } = await prepareMcpSurface(cfg, "goose");

  const marker = "  synap:";
  const block = [
    "  synap:",
    "    name: synap",
    "    type: streamable_http",
    `    uri: "${mcpUrl}"`,
    "    env_keys: []",
    "    timeout: 300",
    `    headers:`,
    `      Authorization: "Bearer ${effectiveApiKey}"`,
  ].join("\n");

  let existing = "";
  if (fs.existsSync(configPath)) {
    try { existing = fs.readFileSync(configPath, "utf-8"); } catch { /* ignore */ }
  }

  let updated: string;
  if (existing.includes(marker)) {
    updated = existing.replace(/  synap:[\s\S]*?(?=\n  [a-zA-Z_]|\s*$)/, block);
  } else if (/^extensions:/m.test(existing)) {
    updated = existing.trimEnd() + "\n" + block + "\n";
  } else {
    updated = (existing ? existing.trimEnd() + "\n\n" : "") + "extensions:\n" + block + "\n";
  }

  writeSecretFile(configPath, updated, { mode: 0o600 });

  const { setSurfaceAgentKey: save } = await import("./pod.js");
  save("goose", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });

  log.success(`Goose config updated: ${configPath}`);
  log.dim("Run `goose session` to pick up the new MCP extension.");
  return true;
}

// ─── Zed ─────────────────────────────────────────────────────────────────────

function zedSettingsPath(): string {
  switch (process.platform) {
    case "darwin": return path.join(os.homedir(), "Library", "Application Support", "Zed", "settings.json");
    case "win32":  return path.join(process.env.APPDATA ?? os.homedir(), "Zed", "settings.json");
    default:       return path.join(os.homedir(), ".config", "zed", "settings.json");
  }
}

async function installZed(cfg: TargetConnectionConfig): Promise<boolean> {
  const settingsPath = zedSettingsPath();
  const settingsDir = path.dirname(settingsPath);
  if (!fs.existsSync(settingsDir)) fs.mkdirSync(settingsDir, { recursive: true });

  const { effectiveApiKey, agentUserId, mcpUrl } = await prepareMcpSurface(cfg, "zed");

  // Zed settings.json is JSONC. The strings-aware reader keeps the `//` of the
  // URLs inside it (a regex strip ate them and the parse failure wiped the
  // file); a file that still does not parse is refused, never replaced.
  const settings = readClientConfig(settingsPath);

  const contextServers = (settings.context_servers ?? {}) as Record<string, unknown>;
  // Pod-derived name — a second pod must not overwrite the first.
  const zedServerName = mcpServerNameFromPodUrl(cfg.podUrl);
  if (zedServerName !== "synap") delete contextServers["synap"];
  contextServers[zedServerName] = {
    source: "custom",
    command: {
      path: "npx",
      args: mcpRemoteArgs(mcpUrl),
      env: { SYNAP_AUTH: `Bearer ${effectiveApiKey}` },
    },
    settings: {},
  };
  settings.context_servers = contextServers;

  writeClientConfig(settingsPath, settings);

  const { setSurfaceAgentKey: save } = await import("./pod.js");
  save("zed", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });

  log.success(`Zed settings updated: ${settingsPath}`);
  log.dim(`Note: Zed settings are JSONC — comments are not kept in the rewrite. The previous file is at ${clientConfigBackupPath(settingsPath)}.`);
  log.dim("Reload Zed to pick up the new context server (mcp-remote bridge).");
  return true;
}

// ─── VS Code (Kilo Code / Cline / Continue / Copilot) ────────────────────────

function vsCodeUserDataDir(): string {
  switch (process.platform) {
    case "darwin": return path.join(os.homedir(), "Library", "Application Support", "Code", "User");
    case "win32":  return path.join(process.env.APPDATA ?? os.homedir(), "Code", "User");
    default:       return path.join(os.homedir(), ".config", "Code", "User");
  }
}

async function installVSCode(cfg: TargetConnectionConfig): Promise<boolean> {
  const mcpJsonPath = path.join(vsCodeUserDataDir(), "mcp.json");
  const mcpDir = path.dirname(mcpJsonPath);
  if (!fs.existsSync(mcpDir)) fs.mkdirSync(mcpDir, { recursive: true });

  const { effectiveApiKey, agentUserId, mcpUrl } = await prepareMcpSurface(cfg, "vscode");

  // VS Code 1.99+ global MCP format uses "servers" (not "mcpServers")
  // VS Code's mcp.json is JSONC (comments, trailing commas). Unreadable → refused.
  const existing = readClientConfig<{ servers?: Record<string, unknown> }>(mcpJsonPath);

  existing.servers = existing.servers ?? {};
  // Pod-derived name — a second pod must not overwrite the first.
  const vscodeServerName = mcpServerNameFromPodUrl(cfg.podUrl);
  if (vscodeServerName !== "synap") delete existing.servers["synap"];
  existing.servers[vscodeServerName] = {
    type: "http",
    url: mcpUrl,
    headers: { Authorization: `Bearer ${effectiveApiKey}` },
  };

  writeClientConfig(mcpJsonPath, existing);

  const { setSurfaceAgentKey: save } = await import("./pod.js");
  save("vscode", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });

  log.success(`VS Code MCP config updated: ${mcpJsonPath}`);
  log.dim("Picked up automatically by Kilo Code, Cline, Continue, and GitHub Copilot.");
  log.dim("Reload VS Code (or open the MCP panel) to activate.");
  return true;
}

/**
 * Derive a stable MCP server name from the pod URL so multi-pod setups
 * (perso + team) don't overwrite each other. e.g. pod.thearch.synap.live → synap-thearch
 */
export function mcpServerNameFromPodUrl(podUrl: string, fallback = "synap"): string {
  try {
    const host = new URL(podUrl).hostname; // pod.thearch.synap.live
    const parts = host.split(".").filter(Boolean);
    if (parts[0] === "pod" && parts[1]) return `synap-${parts[1]}`;
    if (parts[0]) return `synap-${parts[0]}`;
  } catch {
    /* ignore */
  }
  return fallback;
}

/** Merge/replace [mcp_servers.<name>] in a Grok config.toml without a TOML dep. */
function writeGrokTomlMcpServer(
  configPath: string,
  serverName: string,
  opts: { url: string; bearer: string }
): void {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  let existing = "";
  if (fs.existsSync(configPath)) {
    try {
      existing = fs.readFileSync(configPath, "utf-8");
    } catch {
      /* start fresh */
    }
  }

  // Strip any previous section for this server (header through next top-level section)
  const sectionHeader = `[mcp_servers.${serverName}]`;
  const sectionRe = new RegExp(
    // eslint-disable-next-line no-useless-escape
    `\\n?\\[mcp_servers\\.${serverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\][\\s\\S]*?(?=\\n\\[|$)`,
    "g"
  );
  let next = existing.replace(sectionRe, "").replace(/\n{3,}/g, "\n\n").trimEnd();

  const block = [
    "",
    sectionHeader,
    `url = "${opts.url}"`,
    `headers = { Authorization = "Bearer ${opts.bearer}" }`,
    `enabled = true`,
    `startup_timeout_sec = 30`,
    "",
  ].join("\n");

  next = (next ? next + "\n" : "") + block;
  writeSecretFile(configPath, next.endsWith("\n") ? next : next + "\n", {
    mode: 0o600,
  });
}

// ─── Grok (Grok Build TUI) ───────────────────────────────────────────────────

async function installGrok(
  info: TargetInfo,
  cfg: TargetConnectionConfig
): Promise<boolean> {
  const configPath =
    info.mcpConfigPath?.() ?? path.join(os.homedir(), ".grok", "config.toml");
  const serverName = mcpServerNameFromPodUrl(cfg.podUrl);
  const { effectiveApiKey, agentUserId, mcpUrl } = await prepareMcpSurface(
    cfg,
    "grok"
  );

  writeGrokTomlMcpServer(configPath, serverName, {
    url: mcpUrl,
    bearer: effectiveApiKey,
  });

  const { setSurfaceAgentKey: save } = await import("./pod.js");
  save("grok", {
    hubApiKey: effectiveApiKey,
    agentUserId,
    podUrl: cfg.podUrl,
  });

  log.success(`Grok MCP config updated: ${configPath}`);
  log.info(`  Server table: [mcp_servers.${serverName}]`);
  log.info(`  URL:          ${mcpUrl}`);
  log.dim("  Agent key provisioned (not the human profile key).");
  log.blank();
  if (serverName !== "synap") {
    log.dim(
      "Multi-pod: connect each profile separately — server names are derived from the pod host so they don't overwrite:"
    );
    log.dim("  synap connect --target=grok --name=perso");
    log.dim("  synap connect --target=grok --name=team");
  }
  log.dim("Restart Grok (or open a new session) and run: grok mcp doctor");
  return true;
}

async function installGeneric(cfg: TargetConnectionConfig): Promise<boolean> {
  // Provision a real agent key (same as other MCP surfaces) — never paste the
  // human profile key into MCP configs (agents can't approve; human keys on MCP
  // write path are rejected by the pod).
  const { effectiveApiKey, agentUserId, mcpUrl } = await prepareMcpSurface(
    cfg,
    "generic"
  );

  const serverName = mcpServerNameFromPodUrl(cfg.podUrl);
  const httpConfig = {
    [serverName]: {
      url: mcpUrl,
      transport: "http",
      headers: { Authorization: `Bearer ${effectiveApiKey}` },
    },
  };

  log.info("Universal MCP connection config (agent key):");
  log.blank();
  log.info("HTTP direct:");
  // Redacted on screen; the real key is in ~/.synap/mcp-config.json (0600).
  const shown = redactKey(effectiveApiKey);
  log.dim(JSON.stringify({ [serverName]: { ...httpConfig[serverName], headers: { Authorization: `Bearer ${shown}` } } }, null, 2));
  log.blank();
  log.info("Grok Build (~/.grok/config.toml):");
  log.dim(`[mcp_servers.${serverName}]`);
  log.dim(`url = "${mcpUrl}"`);
  log.dim(`headers = { Authorization = "Bearer ${shown}" }`);
  log.blank();
  log.info("stdio bridge (mcp-remote) — key via env, not argv:");
  log.dim(`  command: npx -y ${MCP_REMOTE_PACKAGE} ${mcpUrl} --header "Authorization:\${SYNAP_AUTH}"`);
  log.dim(`  env:     SYNAP_AUTH="Bearer ${shown}"`);
  log.dim("  Real key: ~/.synap/mcp-config.json (0600).");
  log.blank();

  const synapDir = path.join(os.homedir(), ".synap");
  ensureSecretDir(synapDir);

  const configFile = path.join(synapDir, "mcp-config.json");
  // Merge with existing so dual-pod generic installs don't clobber each other
  // Unreadable → refused: it may hold another pod's entry.
  const existing = readClientConfig(configFile);
  const merged = { ...existing, ...httpConfig };
  writeClientConfig(configFile, merged);

  const { setSurfaceAgentKey: save } = await import("./pod.js");
  save("generic", {
    hubApiKey: effectiveApiKey,
    agentUserId,
    podUrl: cfg.podUrl,
  });

  log.success(`MCP config written to ~/.synap/mcp-config.json (server: ${serverName})`);
  log.dim("Prefer: synap connect --target=grok  to auto-write ~/.grok/config.toml");
  return true;
}

// ─── Codex ───────────────────────────────────────────────────────────────────

async function installCodex(
  info: TargetInfo,
  cfg: TargetConnectionConfig
): Promise<boolean> {
  // Codex reads MCP servers from ~/.codex/config.toml (not config.yaml).
  // HTTP MCP format: [mcp_servers.synap] with url, headers, type="http"
  const configPath = info.mcpConfigPath?.() ?? path.join(os.homedir(), ".codex", "config.toml");
  const configDir = path.dirname(configPath);

  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }

  // Read existing config or start fresh
  let existing = "";
  if (fs.existsSync(configPath)) {
    try { existing = fs.readFileSync(configPath, "utf-8"); } catch { /* ignore */ }
  }

  // Build MCP server entry
  const mint = TARGET_KEY_MINT.codex!;
  const { hubApiKey: effectiveApiKey, agentUserId } = await provisionAgentKey(
    cfg.podUrl,
    cfg.apiKey,
    mint.agentType,
    { idempotent: mint.idempotent }
  );
  const { setSurfaceAgentKey } = await import("./pod.js");
  setSurfaceAgentKey("codex", { hubApiKey: effectiveApiKey, agentUserId, podUrl: cfg.podUrl });
  const mcpUrl = buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId);

  const updated = mergeCodexMcpConfig(existing, cfg.podUrl, mcpUrl, effectiveApiKey);

  writeSecretFile(configPath, updated, { mode: 0o600 });

  // Skills → append synap context to ~/.codex/instructions.md
  const instructionsPath = path.join(configDir, "instructions.md");
  let instructions = "";
  if (fs.existsSync(instructionsPath)) {
    try { instructions = fs.readFileSync(instructionsPath, "utf-8"); } catch { /* ignore */ }
  }
  const mergedInstructions = mergeCodexInstructions(instructions, cfg.podUrl, cfg.workspaceId);
  if (mergedInstructions !== instructions) {
    writeSecretFile(instructionsPath, mergedInstructions, { mode: 0o600 });
  }

  log.success(`Codex config updated: ${configPath}`);
  if (cfg.workspaceId) {
    log.dim(`Scoped to workspace: ${cfg.workspaceId}`);
  } else {
    log.dim("Not scoped — all workspaces accessible.");
  }
  log.blank();
  log.dim("Restart Codex CLI to pick up the new MCP server.");
  return true;
}

const CODEX_LEGACY_MARKER = "<!-- synap-skill -->";

/** Host (+port) of a pod URL, for comparing "same pod?" across connects. */
function codexPodHost(url: string): string {
  try { return new URL(url).host.toLowerCase(); } catch { return url; }
}

/**
 * Merge one pod's MCP server into a Codex config.toml. The first pod keeps the
 * historical name `synap`; a DIFFERENT pod gets `synap-<pod>` instead of
 * replacing it. Re-connecting the same pod replaces only its own block.
 * (Which server Codex uses for what is routing: out of scope, see pod-context.ts.)
 */
export function mergeCodexMcpConfig(
  existing: string,
  podUrl: string,
  mcpUrl: string,
  effectiveApiKey: string
): string {
  const blockRe = (name: string) =>
    new RegExp(`\\n?\\[mcp_servers\\.${name}\\][\\s\\S]*?(?=\\n\\[|$)`, "g");

  // Does the plain `synap` entry belong to another pod?
  let name = "synap";
  const legacy = /\[mcp_servers\.synap\][\s\S]*?(?=\n\[|$)/.exec(existing);
  if (legacy) {
    const url = /^\s*url\s*=\s*"([^"]+)"/m.exec(legacy[0])?.[1];
    if (url && codexPodHost(url) !== codexPodHost(podUrl)) {
      name = mcpServerNameFromPodUrl(podUrl, "synap-pod");
    }
  }

  const mcpBlock = [
    "",
    `[mcp_servers.${name}]`,
    `url = "${mcpUrl}"`,
    `http_headers = { Authorization = "Bearer ${effectiveApiKey}" }`,
    `startup_timeout_sec = 30`,
    `enabled = true`,
    "",
  ].join("\n");

  let updated: string;
  if (existing.includes(`[mcp_servers.${name}]`)) {
    updated = existing.replace(blockRe(name), "").replace(/\n{3,}/g, "\n\n").trimEnd();
    updated = (updated ? updated + "\n" : "") + mcpBlock;
  } else {
    updated = existing ? `${existing.trimEnd()}\n${mcpBlock}\n` : mcpBlock;
  }
  if (!updated.endsWith("\n")) updated += "\n";
  return updated;
}

/**
 * Append this pod's access note to Codex instructions.md, once PER POD. The old
 * single `<!-- synap-skill -->` marker made the first pod block every other.
 * A legacy block counts as present only for the pod it names.
 */
export function mergeCodexInstructions(
  instructions: string,
  podUrl: string,
  workspaceId?: string
): string {
  const marker = `<!-- synap-skill pod=${codexPodHost(podUrl)} -->`;
  if (instructions.includes(marker)) return instructions;
  if (instructions.includes(CODEX_LEGACY_MARKER) && instructions.includes(`Pod: ${podUrl}`)) {
    return instructions;
  }
  const snippet = [
    "",
    marker,
    "## Synap pod access",
    `You have access to a Synap data pod via MCP tools (server: ${mcpServerNameFromPodUrl(podUrl, "synap")}).`,
    `Pod: ${podUrl}`,
    workspaceId ? `Default workspace: ${workspaceId}` : "Access: pod-wide",
    "Use the synap MCP tools to search, read, and write entities, memory, and documents.",
    "Always call orient (or list workspaces) first to discover workspace IDs.",
    "",
  ].join("\n");
  return (instructions.trimEnd() + snippet).trimStart() + "\n";
}

// ─── Shared MCP config types ─────────────────────────────────────────────────

interface McpServerConfig {
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

// ─── opencode ────────────────────────────────────────────────────────────────

export interface ProviderInfo {
  providerId: string;
  name: string;
  models: Array<{ id: string; contextWindow?: number }>;
}

export interface ProviderInstallConfig {
  podUrl: string;
  apiKey: string;
}

type ProviderWithKey = ProviderInfo & { apiKey: string | null; baseUrl: string };

async function fetchCredentials(
  podUrl: string,
  apiKey: string
): Promise<{ providers: ProviderWithKey[]; masked: boolean }> {
  const { fetchPodCredentials } = await import("../commands/providers.js");
  return fetchPodCredentials(podUrl, apiKey);
}

/** Prompt the user to pick a provider from the pod and return it with its resolved key. */
async function pickProvider(
  podUrl: string,
  apiKey: string
): Promise<ProviderWithKey | null> {
  const spinner = ora("Fetching providers from pod vault...").start();
  let providers: ProviderWithKey[];
  try {
    const creds = await fetchCredentials(podUrl, apiKey);
    spinner.stop();
    if (creds.masked) {
      // A masked key written into a tool's config would fail on its first call.
      log.warn("This pod gives provider keys only to its own services, not to an agent key.");
      log.dim("Point the tool at the pod's OpenAI-compatible endpoint instead: synap providers pull --target show");
      return null;
    }
    providers = creds.providers;
  } catch (err) {
    spinner.fail(`Could not fetch providers: ${(err as Error).message}`);
    return null;
  }
  const withKeys = providers.filter((p) => p.apiKey);

  if (withKeys.length === 0) {
    log.warn("No providers with API keys found on this pod.");
    log.dim("Add providers and keys in pod admin → Intelligence → Providers.");
    return null;
  }

  if (withKeys.length === 1) return withKeys[0];

  const { choice } = await prompts({
    type: "select",
    name: "choice",
    message: "Which AI provider do you want to use?",
    choices: withKeys.map((p) => ({
      title: `${p.name}  ${chalk.dim(p.providerId)}`,
      value: p.providerId,
    })),
  });

  return withKeys.find((p) => p.providerId === choice) ?? null;
}

export async function installOpencode(cfg: ProviderInstallConfig & { workspaceId?: string; projectId?: string }): Promise<boolean> {
  const provider = await pickProvider(cfg.podUrl, cfg.apiKey);
  if (!provider || !provider.apiKey) return false;

  // Build model map from the chosen provider
  if (provider.models.length === 0) {
    log.warn(`No model IDs found for ${provider.name} — configure models in pod admin → Intelligence → Providers`);
    return false;
  }

  const models: Record<string, { name: string; contextLength?: number }> = {};
  let defaultModel = "";
  for (const m of provider.models) {
    const key = `${provider.providerId}/${m.id}`;
    models[key] = {
      name: m.id,
      ...(m.contextWindow ? { contextLength: m.contextWindow } : {}),
    };
    if (!defaultModel) defaultModel = key;
  }

  const configDir = path.join(os.homedir(), ".config", "opencode");
  const configPath = path.join(configDir, "opencode.json");

  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  // opencode.json is JSONC. Unreadable → refused, never replaced.
  const existing = readClientConfig(configPath);

  const providerBlock = (existing.provider ?? {}) as Record<string, unknown>;
  providerBlock[provider.providerId] = {
    npm: "@ai-sdk/openai-compatible",
    name: provider.name,
    options: { baseURL: provider.baseUrl, apiKey: provider.apiKey },
    models,
  };

  // Provision an agent key so the MCP server runs under its own identity
  const { hubApiKey: agentKey, agentUserId } = await provisionAgentKey(
    cfg.podUrl,
    cfg.apiKey,
    "opencode",
    { idempotent: true }
  );
  const podBase = cfg.podUrl.replace(/\/$/, "");
  const mcpUrl = buildMcpUrl(cfg.podUrl, cfg.workspaceId, cfg.projectId);

  const mcpBlock = (existing.mcp ?? {}) as Record<string, unknown>;
  // Pod-derived name — a second pod must not overwrite the first.
  const opencodeServerName = mcpServerNameFromPodUrl(cfg.podUrl);
  if (opencodeServerName !== "synap") delete mcpBlock["synap"];
  mcpBlock[opencodeServerName] = { type: "remote", url: mcpUrl, headers: { Authorization: `Bearer ${agentKey}` } };

  const updated = {
    $schema: "https://opencode.ai/config.json",
    ...existing,
    provider: providerBlock,
    mcp: mcpBlock,
    ...(existing.model ? {} : { model: defaultModel }),
  };

  writeClientConfig(configPath, updated);

  const { setSurfaceAgentKey: save } = await import("./pod.js");
  save("opencode", { hubApiKey: agentKey, agentUserId, podUrl: cfg.podUrl });

  log.success(`opencode configured: ~/.config/opencode/opencode.json`);
  log.dim(`  AI provider: ${provider.name}  (${Object.keys(models).length} model(s))`);
  log.dim(`  MCP tools:   synap pod at ${podBase}`);
  log.blank();
  log.dim("Restart opencode to pick up the new provider and MCP server.");
  return true;
}

// ─── aider ───────────────────────────────────────────────────────────────────

export async function installAider(cfg: ProviderInstallConfig): Promise<boolean> {
  const provider = await pickProvider(cfg.podUrl, cfg.apiKey);
  if (!provider || !provider.apiKey) return false;

  const defaultModel = provider.models[0]?.id ?? "default";
  const confPath = path.join(os.homedir(), ".aider.conf.yml");

  let existing = "";
  if (fs.existsSync(confPath)) {
    try { existing = fs.readFileSync(confPath, "utf-8"); } catch { /* ignore */ }
  }

  const marker = "# synap-provider";
  const block = [
    marker,
    `openai-api-base: ${provider.baseUrl}`,
    `openai-api-key: ${provider.apiKey}`,
    `model: openai/${defaultModel}`,
    "",
  ].join("\n");

  const updated = existing.includes(marker)
    ? existing.replace(/# synap-provider[\s\S]*?(?=\n[a-zA-Z#]|\s*$)/, block.trimEnd())
    : existing ? `${existing.trimEnd()}\n\n${block}` : block;

  writeSecretFile(confPath, updated.trimEnd() + "\n", { mode: 0o600 });

  log.success(`${provider.name} configured in ~/.aider.conf.yml`);
  log.dim(`  Base URL: ${provider.baseUrl}`);
  log.dim(`  Model:    openai/${defaultModel}`);
  log.blank();
  log.dim("Aider picks up ~/.aider.conf.yml automatically.");
  return true;
}

// ─── MCP config writer ───────────────────────────────────────────────────────

export function writeMcpServerEntry(
  configPath: string,
  serverName: string,
  server: McpServerConfig
): void {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Unreadable → refused (it holds the person's other MCP servers), never
  // "backed up and started fresh".
  const config = readClientConfig<{ mcpServers?: Record<string, McpServerConfig> }>(configPath);

  config.mcpServers = config.mcpServers ?? {};
  config.mcpServers[serverName] = server;

  writeClientConfig(configPath, config);
}

/** Best-effort remove of a named MCP server entry (e.g. legacy `"synap"`). */
export function removeMcpServerEntry(configPath: string, serverName: string): void {
  if (!fs.existsSync(configPath)) return;
  try {
    const config = readClientConfig<{ mcpServers?: Record<string, McpServerConfig> }>(configPath);
    if (!config.mcpServers?.[serverName]) return;
    delete config.mcpServers[serverName];
    if (Object.keys(config.mcpServers).length === 0) delete config.mcpServers;
    writeClientConfig(configPath, config);
  } catch {
    /* leave config alone if unreadable */
  }
}

/**
 * Per-agent governance presets. `creates` is a NAMED pod posture
 * (`create-with-undo`, resolved by the pod — the CLI never re-states its
 * action list): creates happen at once with Undo, everything else waits for
 * you. An optional stricter choice — a new agent follows the pod default
 * ("reversible writes act"). `safe` / `normal` / `crazy` are
 * the legacy action lists below.
 */
export type GovernancePreset = "safe" | "creates" | "normal" | "crazy";

/** The prompt's first choice: write nothing, follow the pod default. */
const POD_DEFAULT_CHOICE = "pod-default";

/** The pod posture name each named preset maps to. */
const PRESET_POSTURE: Partial<Record<GovernancePreset, string>> = {
  creates: "create-with-undo",
};

/**
 * One row of the pod's write-mode list (`AGENT_WRITE_MODE_CHOICES`,
 * @synap-core/types/agents), served on the governance read: the CLI draws it
 * and PATCHes `posture` (null = follow the pod default). It never keeps its
 * own copy, so an older CLI offers what a newer pod knows.
 */
interface PodWriteModeChoice {
  mode: string;
  label: string;
  line: string;
  recommended: boolean;
  posture: string | null;
}

/** `GET /agent-users/:id/governance` — the fields the CLI reads. */
interface AgentGovernanceRead {
  posture: string | null;
  configured: boolean;
  /** Absent on a pod older than the shared list: the legacy prompt is used. */
  writeModeChoices?: PodWriteModeChoice[];
}

/** The pod's list, when this pod serves one the CLI can draw. */
function podWriteModeChoices(
  current: AgentGovernanceRead | null
): PodWriteModeChoice[] | null {
  const list = current?.writeModeChoices;
  if (!Array.isArray(list) || list.length === 0) return null;
  const ok = list.every(
    (c) =>
      c &&
      typeof c.mode === "string" &&
      typeof c.label === "string" &&
      typeof c.line === "string" &&
      (c.posture === null || typeof c.posture === "string")
  );
  return ok ? list : null;
}

/**
 * Ask with the POD's list and write the chosen posture. Choosing the pod
 * default for an agent nobody configured writes nothing (its trust is already
 * the pod's rule).
 */
async function promptPodWriteMode(
  agentUserId: string,
  hubCfg: HubConfig,
  current: AgentGovernanceRead,
  choices: PodWriteModeChoice[]
): Promise<void> {
  const initial = Math.max(
    0,
    choices.findIndex((c) => c.recommended)
  );
  const res = await prompts({
    type: "select",
    name: "mode",
    message: "How should this agent's changes land?",
    choices: choices.map((c) => ({
      title: c.recommended ? `${c.label} (recommended)` : c.label,
      description: c.line,
      value: c.mode,
    })),
    initial,
  });
  const picked = choices.find((c) => c.mode === res.mode);
  if (!picked) return;
  if (picked.posture === null && !current.configured) {
    log.dim(`Agent changes: ${picked.label}. ${picked.line}`);
    return;
  }
  try {
    await hubPatch(
      `/agent-users/${agentUserId}/governance`,
      { posture: picked.posture },
      hubCfg
    );
    log.success(`Agent changes: ${picked.label}. ${picked.line}`);
  } catch (err) {
    if (isPresenceRefusal(err)) {
      needsYouInPodAdmin({
        podUrl: hubCfg.podUrl,
        page: `/agents/${agentUserId}`,
        what: "choose how this agent's changes land",
      });
      return;
    }
    log.warn(`Could not apply agent governance: ${(err as Error).message}`);
  }
}

/**
 * Read an agent's governance, or `null` when the pod has no such read door
 * (a pod older than it: 404/405) — "unknown", never "unset".
 */
async function readAgentGovernance(
  agentUserId: string,
  hubCfg: HubConfig
): Promise<AgentGovernanceRead | null> {
  try {
    return (await hubGet(
      `/agent-users/${agentUserId}/governance`,
      {},
      hubCfg
    )) as AgentGovernanceRead;
  } catch (err) {
    if (err instanceof HubError && (err.status === 404 || err.status === 405))
      return null;
    throw err;
  }
}

// Governance presets — MUST stay in sync with GOVERNANCE_MODES in the backend
// `@synap/governance-policy`. (Single-source TODO: have the backend resolve a
// mode NAME so the CLI never re-states the autoApproveFor list — until then,
// this is the one place to mirror when the backend presets change.)
const GOVERNANCE_PRESETS: Record<
  Exclude<GovernancePreset, "creates">,
  { autoApproveFor: string[]; writesRequireProposal: boolean }
> = {
  safe: {
    autoApproveFor: [
      "search.*", "memory.recall", "entity.read", "document.read",
      "context.*", "filesystem.read", "bento.arrange",
    ],
    writesRequireProposal: true,
  },
  normal: {
    autoApproveFor: [
      "search.*", "memory.recall", "entity.read", "document.read",
      "context.*", "filesystem.read", "bento.arrange",
      "entity.create", "document.create", "relation.create",
      "view.create", "profile.create", "property_def.create",
      "channel.create",
      // Non-destructive edits are instant too (merge / field-level partial —
      // mirrors backend NORMAL). Full-REPLACE writes (document.update,
      // view.update) + destructive ops stay proposal-gated.
      "entity.update", "relation.update", "profile.update", "property_def.update",
      // Capability-substrate creates — "creates are instant" (mirrors backend).
      "automation.create", "playbook.create", "link.create",
      "tool.create", "skill.create",
      "playbook.read", "tool.read", "link.read", "capability.read",
      "terminal.read_logs", "filesystem.write_workspace",
      // Kind + Facets — additive role attach/update/detach (detach is a
      // reversible soft-delete), same tier as entity.create/update (mirrors
      // backend DEFAULT_AUTO_APPROVE / GOVERNANCE_MODES.normal).
      "facet.attach", "facet.update", "facet.detach",
    ],
    writesRequireProposal: false,
  },
  crazy: {
    autoApproveFor: ["*"],
    writesRequireProposal: false,
  },
};

export async function ensureAgentGovernance(
  cfg: { podUrl: string; apiKey: string },
  agentUserId: string,
  presetMode?: GovernancePreset,
  opts: {
    /**
     * Read before write and leave an agent whose approval anyone ever set
     * alone (`synap init`). Explicit commands (`--governance` on a bridge
     * setup) omit it and apply what they were told.
     */
    onlyIfUnset?: boolean;
    /**
     * The pod already knew this agent (setup/agent `alreadyValid`). Only
     * consulted on a pod too old to answer the read: there, a known agent
     * keeps its settings, as before the read door existed.
     */
    knownAgent?: boolean;
  } = {}
): Promise<void> {
  const userId = await resolveUserId(cfg as HubConfig);
  const hubCfg: HubConfig = { ...cfg, userId };

  let current: AgentGovernanceRead | null = null;
  // A failed read (vs a pod that has no read door) is its own fact: the
  // strict fallback below is the same, but the message must not claim the
  // pod is old.
  let readFailed = false;
  try {
    current = await readAgentGovernance(agentUserId, hubCfg);
  } catch (err) {
    readFailed = true;
    log.warn(`Could not read agent approval: ${(err as Error).message}`);
    if (opts.onlyIfUnset) return; // unknown ⇒ never overwrite
  }
  if (opts.onlyIfUnset && current === null && opts.knownAgent) {
    log.dim("Kept this agent's approval settings.");
    return;
  }
  if (opts.onlyIfUnset && current?.configured) {
    log.dim(
      current.posture === "create-with-undo"
        ? 'Agent approval: "creates" — creating happens at once with Undo; changes and deletes wait for you.'
        : "Kept this agent's approval settings."
    );
    return;
  }

  // Non-interactive when a preset is passed (e.g. `--governance creates`);
  // otherwise prompt. "Follow the pod default" is pre-selected and writes
  // nothing: a new agent's trust is the pod's rule, a preset is only ever a
  // stricter (or looser) explicit choice.
  let mode = presetMode;
  // A pod that serves its own list is asked with it (no legacy presets).
  const podChoices = presetMode ? null : podWriteModeChoices(current);
  if (podChoices && current) {
    await promptPodWriteMode(agentUserId, hubCfg, current, podChoices);
    return;
  }
  if (!mode) {
    const res = await prompts({
      type: "select",
      name: "mode",
      message: "Governance — how should this agent's actions be gated?",
      choices: [
        {
          title: "Follow the pod default (recommended)",
          description:
            "Uses your pod's trust setting (Settings › Approvals); change it there anytime.",
          value: POD_DEFAULT_CHOICE,
        },
        {
          title: "Safe — every change requires your approval in Synap Studio",
          description:
            "Creates, updates, and deletes all go through proposals. Maximum control.",
          value: "safe",
        },
        {
          title: "Creates — creating is instant with Undo; changes and deletes need approval",
          description:
            "Agents add new things at once and you can undo each one; edits, new fields, automations and deletes go through proposals.",
          value: "creates",
        },
        {
          title: "Normal — creating & editing are instant, deletes need approval",
          description:
            "Agents create and edit data immediately (edits merge, never wipe fields); deletes and full-content rewrites go through proposals.",
          value: "normal",
        },
        {
          title: "Crazy — everything is instant; revert in Studio if needed",
          description:
            "All actions auto-execute. You can revert anything in Synap Studio.",
          value: "crazy",
        },
      ],
      initial: 0,
    });
    if (!res.mode) return;
    if (res.mode === POD_DEFAULT_CHOICE) {
      log.dim("Agent approval: follows the pod default.");
      return;
    }
    mode = res.mode as GovernancePreset;
  }

  const posture = PRESET_POSTURE[mode];
  // A pod without the read door (`current === null` after a clean read) also
  // predates named postures: it would ignore `posture` and loosen the agent.
  // Fall back to the strictest legacy list rather than guess.
  const podKnowsPostures = current !== null;
  const legacyMode: Exclude<GovernancePreset, "creates"> =
    mode === "creates" ? "safe" : mode;
  const profile = GOVERNANCE_PRESETS[legacyMode] ?? GOVERNANCE_PRESETS.safe;
  try {
    await hubPatch(
      `/agent-users/${agentUserId}/governance`,
      posture && podKnowsPostures
        ? { posture }
        : {
            autoApproveFor: profile.autoApproveFor,
            writesRequireProposal: profile.writesRequireProposal,
          },
      hubCfg
    );
    log.success(
      posture && podKnowsPostures
        ? 'Agent approval: "creates". Creating happens at once with Undo; changes, new fields, automations and deletes wait for you.'
        : mode === "creates"
          ? readFailed
            ? 'Agent approval: "safe" — could not read this pod\'s approval settings, so every change waits for you.'
            : 'Agent approval: "safe" — this pod predates "creates", so every change waits for you.'
          : legacyMode === "normal"
            ? 'Agent approval: "normal". Creating and editing (including profile and property changes and new automations) happen at once; deletes wait for you.'
            : `Agent approval: "${legacyMode}".`
    );
  } catch (err) {
    if (isPresenceRefusal(err)) {
      needsYouInPodAdmin({
        podUrl: hubCfg.podUrl,
        page: `/agents/${agentUserId}`,
        what: "choose how this agent's changes land",
      });
      return;
    }
    log.warn(`Could not apply agent governance: ${(err as Error).message}`);
  }
}
