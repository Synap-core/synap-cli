import { readJsonStrict, writeFileAtomic } from "./atomic-file.js";
import path from "node:path";
import os from "node:os";

const CONFIG_FILE = path.join(os.homedir(), ".synap", "config.json");

export interface AgentProfile {
  podName: string;      // which pod profile to use (maps to pods.<name>)
  apiKey: string;       // dedicated Hub Protocol API key for this agent
  workspaceId?: string; // optional workspace scope
  label?: string;       // human-readable name
  createdAt: string;
  /** Template used to create this agent: twin | assistant | custom */
  template?: "twin" | "assistant" | "custom";
  /** The agent user ID on the pod (from agentUsers.create) */
  agentUserId?: string;
  /** Optional project focus the agent was added with (pod-wide when absent). */
  projectId?: string;
  /** The key's id on the pod (never the secret), for the device request's `held`. */
  keyId?: string;
  /** The engine that runs it (claude-code, codex…), for an agent with a job. */
  agentType?: string;
  /** Its job's slug ("crm-worker"): the agent is (computer, OS user, engine, job). */
  role?: string;
  /** The pod it was made on, so `held` sends its key id to that pod only. */
  podUrl?: string;
}

interface ConfigWithAgents {
  activePod?: string;
  pods?: Record<string, unknown>;
  surfaces?: Record<string, unknown>;
  agents?: Record<string, AgentProfile>;
  agentKeys?: Record<string, { hubApiKey: string; agentUserId?: string }>;
}

/** Throws on an unreadable file — `{}` here would make the next write wipe every pod profile. */
function readConfig(): ConfigWithAgents {
  return readJsonStrict<ConfigWithAgents>(CONFIG_FILE) ?? {};
}

function writeConfig(cfg: ConfigWithAgents): void {
  writeFileAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

/**
 * The agents saved on this computer, by their pod id: what `synap worker
 * --agent <name>` can run here. Both stores (named agents and the keys a
 * client connect saved). An agent saved without its id is not listed.
 */
export function savedAgentsById(): Map<string, string> {
  const cfg = readConfig();
  const out = new Map<string, string>();
  for (const [name, p] of Object.entries(cfg.agents ?? {})) if (p.agentUserId) out.set(p.agentUserId, name);
  for (const [name, k] of Object.entries(cfg.agentKeys ?? {})) {
    if (k.agentUserId && !out.has(k.agentUserId)) out.set(k.agentUserId, name);
  }
  return out;
}

/** What an agent may be named on this computer: it names a file, a log and a service, so never a path. */
export const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function listAgents(): Array<{ name: string; profile: AgentProfile }> {
  const cfg = readConfig();
  return Object.entries(cfg.agents ?? {}).map(([name, profile]) => ({ name, profile }));
}

export function getAgent(name: string): AgentProfile | null {
  const cfg = readConfig();
  return cfg.agents?.[name] ?? null;
}

export function addAgent(name: string, profile: AgentProfile): void {
  const cfg = readConfig();
  cfg.agents = cfg.agents ?? {};
  cfg.agents[name] = profile;
  writeConfig(cfg);
}

export function removeAgent(name: string): void {
  const cfg = readConfig();
  if (!cfg.agents?.[name]) throw new Error(`Agent '${name}' not found`);
  delete cfg.agents[name];
  writeConfig(cfg);
}

/** Every agent name this machine has a key for: `synap agents create` plus connected surfaces. */
export function savedAgentNames(): string[] {
  const cfg = readConfig();
  return [...new Set([...Object.keys(cfg.agents ?? {}), ...Object.keys(cfg.agentKeys ?? {})])].sort();
}

/**
 * Why `name` cannot be used as an agent, or null when it can. A name with no
 * saved key must be refused by whoever asked for it: `resolveAgentOverride`
 * answers null for it and `resolveHubConfig` then falls through to the next
 * key it finds, so a typo would quietly run as another identity.
 */
export function unknownAgentMessage(name: string): string | null {
  const cfg = readConfig();
  if (cfg.agents?.[name] || cfg.agentKeys?.[name]?.hubApiKey) return null;
  const saved = savedAgentNames();
  return saved.length
    ? `No saved agent named "${name}". Saved agents: ${saved.join(", ")}.`
    : `No saved agent named "${name}", and none are saved on this machine. Create one with \`synap agents create\`.`;
}

/** Resolve agent config from SYNAP_AGENT env var. Returns null if not set.
 * cfg.agents holds named agents (synap agents create). cfg.agentKeys holds
 * surface-provisioned identities (synap connect --target=<surface>). Both represent
 * the same concept — a named agent identity — so SYNAP_AGENT resolves across both. */
export function resolveAgentOverride(): AgentProfile | null {
  const name = process.env.SYNAP_AGENT;
  if (!name) return null;
  return savedAgentProfile(name);
}

/** The saved agent `name`, from either store (see `resolveAgentOverride`); null = no key saved for it. */
export function savedAgentProfile(name: string): AgentProfile | null {
  const fromAgents = getAgent(name);
  if (fromAgents) return fromAgents;

  const cfg = readConfig();
  const surfaceKey = cfg.agentKeys?.[name];
  if (surfaceKey?.hubApiKey) {
    return {
      podName: cfg.activePod ?? "default",
      apiKey: surfaceKey.hubApiKey,
      agentUserId: surfaceKey.agentUserId,
      label: name,
      createdAt: "",
    };
  }

  return null;
}
