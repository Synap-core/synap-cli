/**
 * synap connections
 *
 * Everything plugged into your pods, in two sections:
 *   Agents — which pod each agent client points at, and which profile it matches.
 *   Tools  — which services (Gmail, GitHub, …) the active pod has connected.
 *
 *   synap connections
 */

import chalk from "chalk";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { log } from "../utils/logger.js";
import { listPodProfiles } from "../lib/pod.js";
import { TARGETS } from "../lib/targets.js";
import { hubGet, resolveHubConfig } from "../lib/hub-client.js";
import { cliConfigFile } from "../lib/cli-config.js";



interface SurfaceStatus {
  label: string;
  configured: boolean;
  podUrl?: string;
  profile?: string;
  configPath?: string;
}

export async function connections(): Promise<void> {
  const profiles = listPodProfiles();

  // URL → profile name lookup (normalise trailing slash)
  const urlToProfile: Record<string, string> = {};
  for (const p of profiles) {
    urlToProfile[p.config.podUrl.replace(/\/$/, "")] = p.name;
  }

  const surfaces: SurfaceStatus[] = [
    detectClaudeCode(urlToProfile),
    detectClaudeDesktop(urlToProfile),
    detectCursor(urlToProfile),
    detectRaycast(urlToProfile),
    detectGrok(urlToProfile),
  ];

  const configured = surfaces.filter((s) => s.configured);
  const unconfigured = surfaces.filter((s) => !s.configured);

  log.heading("Agents");

  if (configured.length === 0) {
    log.dim("  No agent connected yet.");
  } else {
    // Widths for alignment
    const labelW = Math.max(...surfaces.map((s) => s.label.length)) + 2;
    const profileW = Math.max(10, ...configured.map((s) => (s.profile ?? "(unknown)").length)) + 2;

    for (const s of configured) {
      const icon = s.profile ? chalk.green("●") : chalk.yellow("●");
      const label = s.label.padEnd(labelW);
      const profileStr = s.profile
        ? chalk.bold(s.profile.padEnd(profileW))
        : chalk.yellow("(unknown pod)".padEnd(profileW));
      const url = chalk.dim(s.podUrl ?? "");
      console.log(`  ${icon} ${label} ${profileStr} ${url}`);
    }

    for (const s of unconfigured) {
      console.log(`  ${chalk.dim("○")} ${chalk.dim(s.label.padEnd(labelW))} ${chalk.dim("not configured")}`);
    }
  }

  if (profiles.length > 0) await printTools();

  log.blank();
  if (profiles.length > 1) {
    log.dim("synap pods use <name>      — switch ALL agents to a pod");
  }
  log.dim("synap connect              — connect an agent or a tool");
  log.dim("synap agents list          — every agent on the pod, not only this machine's");
}

/**
 * The active pod's connected services. A failed read says so — it must never
 * render as "none connected".
 */
async function printTools(): Promise<void> {
  log.heading("Tools & accounts");
  let res: {
    providers?: Array<{ provider: string; displayName?: string; connected: boolean }>;
    nangoStatus?: "ok" | "error";
    nangoError?: { reason?: string; message?: string };
  };
  try {
    const cfg = await resolveHubConfig();
    res = (await hubGet("/connectors/providers", {}, cfg)) as typeof res;
  } catch (err) {
    log.warn(`  Couldn't check tools: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (res.nangoStatus === "error") {
    log.warn(`  Couldn't check tools (${res.nangoError?.reason ?? "unknown"}) — state unknown.`);
    return;
  }
  const providers = res.providers ?? [];
  const connected = providers.filter((p) => p.connected);
  if (connected.length === 0) {
    log.dim("  None connected yet.");
  } else {
    for (const p of connected) console.log(`  ${chalk.green("●")} ${p.displayName ?? p.provider}`);
  }
  const available = providers.length - connected.length;
  if (available > 0) log.dim(`  ${available} more available — synap connect --tool`);
}

// ─── Surface detectors ────────────────────────────────────────────────────────

function detectClaudeCode(urlToProfile: Record<string, string>): SurfaceStatus {
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  try {
    if (!fs.existsSync(settingsPath)) return { label: "Claude Code", configured: false, configPath: settingsPath };
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as { env?: Record<string, string> };
    const podUrl = settings.env?.SYNAP_POD_URL;
    if (!podUrl) return { label: "Claude Code", configured: false, configPath: settingsPath };
    const profile = urlToProfile[podUrl.replace(/\/$/, "")];
    return { label: "Claude Code", configured: true, podUrl, profile, configPath: settingsPath };
  } catch {
    return { label: "Claude Code", configured: false, configPath: settingsPath };
  }
}

function detectClaudeDesktop(urlToProfile: Record<string, string>): SurfaceStatus {
  const configPath = TARGETS["claude-desktop"].mcpConfigPath?.();
  if (!configPath) return { label: "Claude Desktop", configured: false };
  try {
    if (!fs.existsSync(configPath)) return { label: "Claude Desktop", configured: false, configPath };
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
      mcpServers?: Record<string, { args?: string[]; url?: string }>;
    };
    const synap = config.mcpServers?.["synap"];
    if (!synap) return { label: "Claude Desktop", configured: false, configPath };

    // stdio bridge: args = ["-y", "mcp-remote", "<podUrl>/mcp", "--header", "..."]
    const rawUrl = synap.args?.[2] ?? synap.url;
    const podUrl = rawUrl?.replace(/\/mcp$/, "");
    if (!podUrl) return { label: "Claude Desktop", configured: false, configPath };
    const profile = urlToProfile[podUrl.replace(/\/$/, "")];
    return { label: "Claude Desktop", configured: true, podUrl, profile, configPath };
  } catch {
    return { label: "Claude Desktop", configured: false, configPath };
  }
}

function detectCursor(urlToProfile: Record<string, string>): SurfaceStatus {
  const configPath = TARGETS["cursor"].mcpConfigPath?.();
  if (!configPath) return { label: "Cursor", configured: false };
  try {
    if (!fs.existsSync(configPath)) return { label: "Cursor", configured: false, configPath };
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
      mcpServers?: Record<string, { url?: string }>;
    };
    const synap = config.mcpServers?.["synap"];
    const rawUrl = synap?.url;
    const podUrl = rawUrl?.replace(/\/mcp$/, "");
    if (!podUrl) return { label: "Cursor", configured: false, configPath };
    const profile = urlToProfile[podUrl.replace(/\/$/, "")];
    return { label: "Cursor", configured: true, podUrl, profile, configPath };
  } catch {
    return { label: "Cursor", configured: false, configPath };
  }
}

/** Detect Grok Build MCP: any [mcp_servers.synap*] with a /mcp URL in ~/.grok/config.toml */
function detectGrok(urlToProfile: Record<string, string>): SurfaceStatus {
  const configPath = path.join(os.homedir(), ".grok", "config.toml");
  try {
    if (!fs.existsSync(configPath)) {
      return { label: "Grok", configured: false, configPath };
    }
    const text = fs.readFileSync(configPath, "utf-8");
    // Match [mcp_servers.synap...] blocks and their url =
    const blockRe =
      /\[mcp_servers\.(synap[^\]]*)\][\s\S]*?url\s*=\s*"([^"]+)"/g;
    let match: RegExpExecArray | null;
    const urls: string[] = [];
    while ((match = blockRe.exec(text)) !== null) {
      urls.push(match[2].replace(/\/mcp\/?$/, ""));
    }
    if (urls.length === 0) {
      return { label: "Grok", configured: false, configPath };
    }
    // Prefer first; multi-pod shows primary + count in label
    const podUrl = urls[0];
    const profile = urlToProfile[podUrl.replace(/\/$/, "")];
    const label =
      urls.length > 1 ? `Grok (${urls.length} pods)` : "Grok";
    return {
      label,
      configured: true,
      podUrl,
      profile,
      configPath,
    };
  } catch {
    return { label: "Grok", configured: false, configPath };
  }
}

// Raycast reads ~/.synap/config.json directly. It can have a per-surface pod
// override (surfaces.raycast); falls back to activePod if not set.
function detectRaycast(urlToProfile: Record<string, string>): SurfaceStatus {
  try {
    const configPath = cliConfigFile();
    if (!fs.existsSync(configPath)) return { label: "Raycast", configured: false };
    const raw = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
      activePod?: string;
      surfaces?: Record<string, string>;
      pods?: Record<string, { podUrl: string }>;
    };
    const podName = raw.surfaces?.["raycast"] ?? raw.activePod;
    const podUrl = podName && raw.pods?.[podName]?.podUrl;
    if (!podUrl || !podName) return { label: "Raycast", configured: false };
    const profile = urlToProfile[podUrl.replace(/\/$/, "")] ?? podName;
    const hasOverride = Boolean(raw.surfaces?.["raycast"]);
    return {
      label: hasOverride ? "Raycast (own pod)" : "Raycast",
      configured: true,
      podUrl,
      profile,
    };
  } catch {
    return { label: "Raycast", configured: false };
  }
}
