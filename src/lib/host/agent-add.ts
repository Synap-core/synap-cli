/**
 * `agent_add` (backend#1764; founder decision 6d3306dd, one install command,
 * then everything from pod admin): a person adds an agent from a template to
 * this computer in pod admin, and the WAKER's host runner does the rest, with
 * no terminal:
 *
 *   lease (jobKinds ["agent_add"]) ─▶ heartbeat running ─▶ read the template
 *   ─▶ look for its program ─▶ collect the agent's key ONCE ─▶ save the agent
 *   here ─▶ write the program's MCP config ─▶ check its sign-in ─▶ finish
 *
 * Two steps run earlier than the pod's contract lists them, both on this
 * computer only: the template is read and its program looked for BEFORE the
 * key is collected (a key is minted only for a program that is here; a
 * template that cannot be read mints nothing), and the agent is saved BEFORE
 * its MCP config is written (a config that cannot be written never loses the
 * key, which the pod hands out once).
 *
 * The agent's key never appears in a log line, a step, an excerpt or an error.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onPath } from "../agent-detect.js";
import { parseMcpSpec, writeTemplateMcp, type AgentMcpSpec } from "../template-mcp.js";
import { hideFromReads } from "./confine.js";
import { maskSecrets } from "./logs.js";
import { EXCERPT_MAX, redactSecrets, type ProcessResult } from "./tool.js";
import { runProcess } from "./tool-run.js";
import type { RunnerDeps } from "./lease.js";
import {
  ABORT_LOST,
  ABORT_RUNNER_STOPPED,
  fitFinishBody,
  HostLeaseLostError,
  type AgentAddJobOutput,
  type FetchLike,
  type FinishBody,
  type FinishStep,
  type HeldJob,
  type HostHub,
  type HostJobAgentKeyAnswer,
  type LeasedAgentAddJob,
} from "./wire.js";

/**
 * The fields of a served agent template (`GET /api/hub/agent-templates/:slug`,
 * backend `AgentTemplate`) this job reads.
 * TODO(@synap-core/types/agent-template): read the published template type
 * once a types release carries it.
 */
export interface ServedAgentTemplate {
  slug: string;
  name: string;
  harness: string;
  detect: { bins?: string[]; homePaths?: string[] } | null;
  /** Read with `parseMcpSpec` (null: the template names no MCP config file). */
  mcp: unknown;
  requires: { login?: { program: string; args: string[]; okExit: number } } | null;
  wake: { program?: string } | null;
  /** How long one run of its wake may last (`runTimeLimitMs`). */
  timeoutSeconds?: unknown;
  launch?: { program?: string } | null;
  /** How its program reopens a conversation (`lib/reopen.ts` checks it; never trusted as it comes). */
  reopen?: unknown;
  version?: string | null;
}

/** What an `agent_add` needs on this computer (`liveAgentAddContext`; fakes in tests). */
export interface AgentAddContext {
  podUrl: string;
  /** This computer's own key: reads the template and collects the agent's key. */
  computerKey: string;
  home: string;
  pathEnv: string;
  platform: NodeJS.Platform;
  fetchImpl: FetchLike;
  /** Saves the agent on this computer; answers the name `synap worker --agent` knows it by. */
  save: (agent: HostJobAgentKeyAnswer) => Promise<string>;
  /** Runs the template's sign-in check (one argv, never a shell line). */
  run: (argv: string[], opts: { timeoutMs: number }) => Promise<ProcessResult>;
  /**
   * For a template that names no MCP config: connect the program to the pod
   * with the agent's key through the writer `synap init` uses for it
   * (`installForTarget`). Null: Synap has no writer for this program.
   */
  connectProgram: (agent: HostJobAgentKeyAnswer) => Promise<{ ok: boolean; detail: string } | null>;
}

/** How long the sign-in check may run. */
export const LOGIN_CHECK_TIMEOUT_MS = 20_000;

const podBase = (podUrl: string) => podUrl.replace(/\/+$/, "");

/** `{code, error}` of a pod refusal, each cut to a line; never anything else of the body. */
function refusalWords(text: string): string {
  try {
    const b = JSON.parse(text) as { code?: unknown; error?: unknown };
    const code = typeof b.code === "string" ? ` ${b.code.slice(0, 60)}` : "";
    const error = typeof b.error === "string" ? `: ${b.error.replace(/\s+/g, " ").slice(0, 300)}` : "";
    return `${code}${error}`;
  } catch {
    return "";
  }
}

/** The installed template, full, read with the computer's key. THROWS when it cannot be read. */
export async function fetchAgentTemplate(
  c: Pick<AgentAddContext, "podUrl" | "computerKey" | "fetchImpl">,
  slug: string
): Promise<ServedAgentTemplate> {
  // A template from an added source is `<source>/<slug>`: one more path segment, each encoded.
  const res = await c.fetchImpl(`${podBase(c.podUrl)}/api/hub/agent-templates/${slug.split("/").map(encodeURIComponent).join("/")}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${c.computerKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  // empty-ok: only the refusal's words; the status is thrown either way.
  const text = await res.text().catch(() => "");
  if (!res.ok) throw Object.assign(new Error(`the pod answered HTTP ${res.status}${refusalWords(text)}`), { status: res.status });
  let body: { template?: ServedAgentTemplate };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error("the pod's answer is not JSON");
  }
  if (!body.template || typeof body.template !== "object") throw new Error("the pod's answer carries no template");
  return body.template;
}

/** The fields of a lean template this CLI reads: what names the agent types, and the program. */
export interface ServedAgentTemplateLean {
  slug: string;
  name: string;
  harness: string;
  aliases: string[];
  detect: { bins?: string[] } | null;
  wake: { program?: string } | null;
}

/**
 * The installed templates, lean, read with the same key (`GET /api/hub/agent-templates`):
 * slug, harness and aliases are what names the agent types. THROWS when it cannot be read
 * (an older pod without the route throws status 404).
 */
export async function fetchAgentTemplateList(
  c: Pick<AgentAddContext, "podUrl" | "computerKey" | "fetchImpl">
): Promise<ServedAgentTemplateLean[]> {
  const res = await c.fetchImpl(`${podBase(c.podUrl)}/api/hub/agent-templates`, {
    method: "GET",
    headers: { Authorization: `Bearer ${c.computerKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  // empty-ok: only the refusal's words; the status is thrown either way.
  const text = await res.text().catch(() => "");
  if (!res.ok) throw Object.assign(new Error(`the pod answered HTTP ${res.status}${refusalWords(text)}`), { status: res.status });
  let body: { templates?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error("the pod's answer is not JSON");
  }
  if (!Array.isArray(body.templates)) throw new Error("the pod's answer carries no templates");
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((a): a is string => typeof a === "string") : []);
  return body.templates.flatMap(
    (t: { slug?: unknown; name?: unknown; harness?: unknown; aliases?: unknown; detect?: { bins?: unknown } | null; wake?: { program?: unknown } | null }) =>
      typeof t?.slug === "string" && typeof t.harness === "string"
        ? [
            {
              slug: t.slug,
              name: typeof t.name === "string" && t.name ? t.name : t.slug,
              harness: t.harness,
              aliases: strings(t.aliases),
              detect: t.detect ? { bins: strings(t.detect.bins) } : null,
              wake: typeof t.wake?.program === "string" ? { program: t.wake.program } : null,
            },
          ]
        : []
  );
}

/**
 * `POST /host-jobs/:id/agent-key {leaseId}`: the agent's key, once. A 404, or
 * a 409 `LEASE_LOST`, is the lease gone ({@link HostLeaseLostError}); any
 * other refusal THROWS with the pod's own words. No error ever carries the
 * answer's body: a good one holds the key.
 */
export async function collectAgentKey(
  c: Pick<AgentAddContext, "podUrl" | "computerKey" | "fetchImpl">,
  job: HeldJob
): Promise<HostJobAgentKeyAnswer> {
  const res = await c.fetchImpl(`${podBase(c.podUrl)}/api/hub/host-jobs/${encodeURIComponent(job.id)}/agent-key`, {
    method: "POST",
    headers: { Authorization: `Bearer ${c.computerKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ leaseId: job.leaseId }),
    signal: AbortSignal.timeout(30_000),
  });
  // empty-ok: an unreadable body is said by its status below.
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let code: unknown;
    try {
      code = (JSON.parse(text) as { code?: unknown }).code;
    } catch {
      code = undefined;
    }
    if (res.status === 404 || (res.status === 409 && code === "LEASE_LOST")) throw new HostLeaseLostError(job.id, res.status);
    throw new Error(`the pod refused (HTTP ${res.status}${refusalWords(text)})`);
  }
  let a: Partial<HostJobAgentKeyAnswer>;
  try {
    a = JSON.parse(text) as Partial<HostJobAgentKeyAnswer>;
  } catch {
    throw new Error("the pod's answer is not JSON");
  }
  if (typeof a.apiKey !== "string" || !a.apiKey || typeof a.agentUserId !== "string" || typeof a.agentType !== "string") {
    throw new Error("the pod's answer is not an agent's key");
  }
  return a as HostJobAgentKeyAnswer;
}

/**
 * The template's program on this computer: its `detect.bins` on PATH (else the
 * program its wake, launch or sign-in check runs), then its `detect.homePaths`
 * under home. A template that names nothing to look for is `found: false`,
 * with why: this computer cannot tell it is here.
 */
export function detectTemplateProgram(
  t: ServedAgentTemplate,
  env: Pick<AgentAddContext, "home" | "pathEnv" | "platform">
): { detect: AgentAddJobOutput["detect"]; looked: string } {
  const named = t.detect?.bins?.length
    ? t.detect.bins
    : [t.wake?.program, t.launch?.program, t.requires?.login?.program].filter((p): p is string => typeof p === "string" && !!p);
  const bins = [...new Set(named)];
  for (const bin of bins) {
    const found = onPath(bin, env.pathEnv, env.platform);
    if (found) return { detect: { found: true, path: found }, looked: bin };
  }
  const homePaths = t.detect?.homePaths ?? [];
  const home = path.resolve(env.home);
  for (const rel of homePaths) {
    const at = path.resolve(home, rel);
    // A home path stays under home (the template is data from outside the computer).
    if (!at.startsWith(home + path.sep)) continue;
    if (fs.existsSync(at)) return { detect: { found: true }, looked: `~/${rel}` };
  }
  const looked = [...bins.map((b) => `${b} on PATH`), ...homePaths.map((p) => `~/${p}`)].join(", ");
  return { detect: { found: false }, looked: looked || "the template names no program to look for" };
}

/**
 * Work one leased `agent_add` to its end. Returns the finish body sent, or
 * null when the lease was lost (nothing more is said to the pod).
 */
export async function runAgentAdd(
  job: LeasedAgentAddJob,
  d: AgentAddContext & {
    hub: Pick<HostHub, "heartbeat" | "finish">;
    log: (line: string) => void;
    /** Aborted by the runner's heartbeat loop (`runJob`) when a person asks to stop or the lease is lost. */
    signal?: AbortSignal;
  }
): Promise<FinishBody | null> {
  const startedAt = Date.now();
  const steps: FinishStep[] = [];
  const secrets = [d.computerKey];
  const mask = (text: string) => maskSecrets(redactSecrets(text), secrets);
  const say = (line: string) => d.log(`job ${job.id}: ${mask(line)}`);
  const slug = job.spec.templateSlug;

  const finish = async (status: FinishBody["status"], output?: AgentAddJobOutput, why?: string): Promise<FinishBody | null> => {
    if (why) {
      steps.push({ name: "add the agent", ok: false, detail: mask(why) });
      say(why);
    }
    const body = fitFinishBody({
      status,
      durationMs: Date.now() - startedAt,
      steps,
      ...(output ? { output: output as unknown as Record<string, unknown> } : {}),
    });
    await d.hub.finish(job, body);
    say(`finished ${status}`);
    return { leaseId: job.leaseId, ...body };
  };

  try {
    // The key is handed out only while the job runs: this heartbeat comes first.
    const beat = await d.hub.heartbeat(job, "running");
    if (beat.stopRequested) return await finish("stopped", undefined, "a person asked to stop this job");

    let template: ServedAgentTemplate;
    let mcp: AgentMcpSpec | null;
    try {
      template = await fetchAgentTemplate(d, slug);
      mcp = parseMcpSpec(slug, template.mcp);
    } catch (err) {
      return await finish("failed", undefined, `the agent template ${slug} could not be read: ${(err as Error).message}`);
    }
    steps.push({ name: `read the agent template ${slug}`, ok: true });

    const { detect, looked } = detectTemplateProgram(template, d);
    if (!detect.found) {
      steps.push({ name: `look for ${template.name}`, ok: false, detail: `not found: ${looked}` });
      return await finish("failed", { detect }, `${template.name} is not installed on this computer (looked for ${looked}): install it, then add the agent again in pod admin`);
    }
    steps.push({ name: `look for ${template.name}`, ok: true, detail: detect.path ?? looked });

    // A stop asked, the lease lost, or the runner stopping while the template was read: no key is minted.
    if (d.signal?.aborted) {
      const why = d.signal.reason;
      if (why === ABORT_LOST) {
        say("the lease was lost; not reported");
        return null;
      }
      if (why === ABORT_RUNNER_STOPPED) return await finish("infra", { detect }, "the host runner was stopped mid-job");
      return await finish("stopped", { detect }, "a person asked to stop this job");
    }
    let agent: HostJobAgentKeyAnswer;
    try {
      agent = await collectAgentKey(d, job);
    } catch (err) {
      if (err instanceof HostLeaseLostError) throw err;
      return await finish("failed", { detect }, `the agent's key was not handed out: ${(err as Error).message}. Add the agent again in pod admin`);
    }
    secrets.push(agent.apiKey);
    steps.push({ name: "collect the agent's key", ok: true, detail: agent.displayName });
    const output: AgentAddJobOutput = { detect };

    try {
      const name = await d.save(agent);
      steps.push({ name: `save ${agent.displayName} on this computer`, ok: true, detail: `synap worker --agent ${name}` });
    } catch (err) {
      return await finish("failed", output, `the agent could not be saved on this computer, so its key is lost: ${(err as Error).message}. Add the agent again in pod admin`);
    }

    if (mcp) {
      try {
        const { file, change } = writeTemplateMcp(mcp, { home: d.home, podUrl: d.podUrl, apiKey: agent.apiKey });
        output.mcpConfigPath = file;
        steps.push({ name: `write ${template.name}'s MCP config`, ok: true, detail: `${file} (${change})` });
        // It holds the agent's key: no read job on this computer sees it (confine.ts). A record that
        // cannot be written is said in its own step.
        try {
          hideFromReads(file, d.home);
        } catch (err) {
          steps.push({ name: `hide ${template.name}'s MCP config from read jobs`, ok: false, detail: mask((err as Error).message) });
        }
      } catch (err) {
        return await finish("failed", output, `${template.name}'s MCP config was not written: ${(err as Error).message}. The agent is saved here (synap connect can write it); or add the agent again in pod admin`);
      }
    } else {
      // No MCP config file in the template (Claude Code, Cursor…): the program is
      // connected through the writer `synap init` uses for it. Never a silent done.
      let connected: { ok: boolean; detail: string } | null;
      try {
        connected = await d.connectProgram(agent);
      } catch (err) {
        connected = { ok: false, detail: (err as Error).message };
      }
      if (!connected) {
        steps.push({
          name: `connect ${template.name} to the pod`,
          ok: false,
          detail: `not connected: Synap has no way to write ${template.name}'s MCP config from here. The agent is saved on this computer; connect the program by hand`,
        });
      } else if (!connected.ok) {
        return await finish("failed", output, `${template.name} was not connected to the pod: ${connected.detail}`);
      } else {
        steps.push({ name: `connect ${template.name} to the pod`, ok: true, detail: connected.detail });
      }
    }

    const login = template.requires?.login;
    if (login) {
      // Only the program found above, at the path found: a template never runs another program here.
      const loginAt = onPath(login.program, d.pathEnv, d.platform);
      if (!detect.path || loginAt !== detect.path) {
        steps.push({
          name: `check ${template.name} is signed in`,
          ok: true,
          detail: `skipped: ${login.program} is not the program found (${detect.path ?? looked})`,
        });
      } else {
        const r = await d.run([detect.path, ...login.args], { timeoutMs: LOGIN_CHECK_TIMEOUT_MS });
        const ok = r.exitCode === login.okExit;
        const excerpt = mask([r.stdout, r.stderr, r.error ?? ""].filter(Boolean).join("\n").trim()).slice(0, EXCERPT_MAX);
        output.login = { ok, exitCode: r.exitCode, ...(excerpt ? { excerpt } : {}) };
        steps.push({ name: `check ${template.name} is signed in`, ok, detail: `${[login.program, ...login.args].join(" ")}: exit ${r.exitCode ?? "none"}` });
      }
    }

    return await finish("done", output);
  } catch (err) {
    if (err instanceof HostLeaseLostError) {
      say(`${err.message}; not reported`);
      return null;
    }
    throw err;
  }
}

/**
 * `runJob`'s door for an `agent_add`. A runner without `agentAdd` never names
 * the kind in its lease, so the pod never hands it one; should it, the job is
 * finished failed with why rather than left to expire.
 */
export async function runAgentAddJob(job: LeasedAgentAddJob, deps: Pick<RunnerDeps, "hub" | "log" | "agentAdd" | "signal">): Promise<FinishBody | null> {
  if (deps.agentAdd) return runAgentAdd(job, { ...deps.agentAdd, hub: deps.hub, log: deps.log, signal: deps.signal });
  const body = fitFinishBody({
    status: "failed" as const,
    steps: [{ name: "add the agent", ok: false, detail: "this computer's host runner does not add agents: the waker does (synap waker install)" }],
  });
  try {
    await deps.hub.finish(job, body);
  } catch (err) {
    if (err instanceof HostLeaseLostError) return null;
    throw err;
  }
  return { leaseId: job.leaseId, ...body };
}

/**
 * Save an added agent where the readers already look (as an approved device
 * grant's agents are, `saveDeviceGrant`): a duty's agent under its duty's
 * name; a program's plain agent in the surface key store when the program is
 * a surface (claude-code, codex, …), else under its program's name. Each is
 * found by `synap worker --agent <name>` and by the waker (`savedAgentsById`).
 *
 * The name comes from the pod's answer, so it is checked like a name a person
 * types (`AGENT_NAME`: it names files and a service); and a name already saved
 * here for ANOTHER agent is refused, never overwritten (that agent would lose
 * its key). The same agent saved again (a new key) replaces its own entry.
 */
export async function saveAddedAgent(agent: HostJobAgentKeyAnswer, podUrl: string): Promise<string> {
  const pod = await import("../pod.js");
  const { addAgent, AGENT_NAME, getAgent } = await import("../agents-config.js");
  const same = (u: string) => podBase(u) === podBase(podUrl);
  const refuseOther = (name: string, held: { agentUserId?: string } | null) => {
    if (held?.agentUserId && held.agentUserId !== agent.agentUserId) {
      throw new Error(`another agent (${held.agentUserId}) is already saved here as "${name}": it was left as it is`);
    }
  };
  if (!agent.role && (pod.SURFACE_NAMES as readonly string[]).includes(agent.agentType)) {
    refuseOther(agent.agentType, pod.getSurfaceAgentKey(agent.agentType as import("../pod.js").SurfaceName, podUrl));
    pod.setSurfaceAgentKey(agent.agentType as import("../pod.js").SurfaceName, {
      hubApiKey: agent.apiKey,
      agentUserId: agent.agentUserId,
      podUrl,
      ...(agent.keyId ? { keyId: agent.keyId } : {}),
    });
    return agent.agentType;
  }
  const name = agent.role ?? agent.agentType;
  if (!AGENT_NAME.test(name)) throw new Error(`"${name}" cannot name an agent on this computer: letters, digits, dot, dash or underscore only`);
  refuseOther(name, getAgent(name));
  addAgent(name, {
    podName: pod.listPodProfiles().find((p) => same(p.config.podUrl))?.name ?? "default",
    podUrl,
    apiKey: agent.apiKey,
    agentUserId: agent.agentUserId,
    ...(agent.keyId ? { keyId: agent.keyId } : {}),
    agentType: agent.agentType,
    ...(agent.role ? { role: agent.role } : {}),
    label: agent.displayName,
    createdAt: new Date().toISOString(),
  });
  return name;
}

/** The real context on this computer (the waker's runner). */
export function liveAgentAddContext(podUrl: string, computerKey: string): AgentAddContext {
  return {
    podUrl,
    computerKey,
    home: os.homedir(),
    pathEnv: process.env.PATH ?? "",
    platform: process.platform,
    fetchImpl: fetch,
    save: (agent) => saveAddedAgent(agent, podUrl),
    run: (argv, o) => runProcess(argv, { timeoutMs: o.timeoutMs }),
    connectProgram: (agent) => connectWithInitWriter(agent, podUrl, computerKey),
  };
}

/**
 * The program's MCP connection, written the way `synap init` writes it: the
 * agent's key is handed to the program's installer (`presetApprovedKey`, so it
 * mints nothing) and `installForTarget` runs unattended, its output held. Null
 * when the program has no installer (not a `synap connect` target).
 */
export async function connectWithInitWriter(
  agent: HostJobAgentKeyAnswer,
  podUrl: string,
  computerKey: string
): Promise<{ ok: boolean; detail: string } | null> {
  // A duty's agent is run by its worker, which hands the program the pod at each run: its
  // key never goes into the program's own config (that is the plain agent's).
  if (agent.role) return { ok: true, detail: `a duty's agent: its worker (synap worker --agent ${agent.role}) connects the program at each run` };
  const { isTargetName, installForTarget, TARGETS } = await import("../targets.js");
  if (!isTargetName(agent.agentType)) return null;
  const { presetApprovedKey } = await import("../batch-approval.js");
  const { withHeldOutput } = await import("../init-output.js");
  presetApprovedKey(agent.agentType, { hubApiKey: agent.apiKey, agentUserId: agent.agentUserId });
  const run = await withHeldOutput(() =>
    installForTarget(agent.agentType as import("../targets.js").TargetName, { podUrl, apiKey: computerKey, unattended: true }, { verify: false })
  );
  const info = TARGETS[agent.agentType as keyof typeof TARGETS];
  const label = info?.label ?? agent.agentType;
  if (run.value === true) {
    // The files it wrote hold the agent's key: no read job on this computer sees them (confine.ts).
    // A record that cannot be written is said in the step, never the connect's failure.
    try {
      for (const f of [info?.mcpConfigPath?.(), info && "path" in info.keyStore ? info.keyStore.path() : null]) if (f) hideFromReads(f);
    } catch (err) {
      return { ok: true, detail: `${label} connected (synap connect --target ${agent.agentType}); its config is NOT hidden from read jobs: ${(err as Error).message}` };
    }
    return { ok: true, detail: `${label} connected (synap connect --target ${agent.agentType})` };
  }
  const why = run.error instanceof Error ? run.error.message : run.error !== undefined ? String(run.error) : run.held.trim().split("\n").pop() ?? "its installer did not finish";
  return { ok: false, detail: why };
}
