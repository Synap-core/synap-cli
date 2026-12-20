/**
 * Which program a worker starts for its agent: the ENGINE.
 *
 * The pod says which agent template the agent is an instance of, and how that
 * template starts headless (its roster, `synap_list_agents` → `template.slug`
 * and `template.wake`, the pod's one template seam `resolveAgentTemplate`): a
 * program and its argv with `{param}` placeholders. The pod is the source. Only
 * when it serves no block (an older pod, or a built-in template the pod holds
 * no row for) is the block read from the catalog installed with this synap
 * (`readAgentTemplateWake`). Never a list kept here.
 *
 * What a pod serves becomes a program run on this computer, so it is PINNED
 * (`checkEnginePin`): the first run records the program, its absolute path and
 * the argv shape in `~/.synap/worker/<agent>/engine.json`. A later start that
 * would run anything else runs it unasked only when the same program at the
 * same path takes new arguments from a catalog update of an official template
 * the person applied on the pod (the pin follows, said in the log and the
 * rooms); any other is refused, with the old and new command and its
 * fingerprint, until it is accepted (`synap worker accept --expect`). A wake
 * change never needs `synap worker install`.
 *
 * Two adapters:
 *   - `claude`  — a template whose harness is Claude Code keeps the worker's own
 *     richer path (stream-json, accounts, usage-limit resumes, design runs);
 *   - `program` — every other wake: the argv rendered from the run's params,
 *     the program spawned, its output and exit code are the run's result.
 *
 * Nothing here falls back silently: no template, a template without a wake, a
 * program missing from this computer, a roster that could not be read are each
 * refused with what to do.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readAgentTemplateWake, type AgentTemplateWake, type AgentWakeSpec } from "../lib/agent-template.js";
import { fetchAgentTemplate, type AgentAddContext } from "../lib/host/agent-add.js";
import { parseMcpSpec, type AgentMcpSpec } from "../lib/template-mcp.js";
import type { McpCallClient } from "../lib/mcp-call.js";
import { writeFileAtomic } from "../lib/atomic-file.js";
import { findOnPath } from "./worker-github-broker.js";

/** The harness the worker's own Claude Code path runs. */
export const CLAUDE_HARNESS = "claude-code";

/** Where the wake block came from: the pod's roster, or this synap's catalog (an older pod, a built-in template). */
export type WakeSource = "pod" | "catalog";

export type WorkerEngine =
  | { kind: "claude"; template: string; version?: string | null; source?: WakeSource; official?: boolean }
  | {
      kind: "program";
      template: string;
      program: string;
      programPath: string;
      wake: AgentWakeSpec;
      version?: string | null;
      source?: WakeSource;
      /** The pod says the template is one of Synap's official ones (`template.official`); absent = it does not say. */
      official?: boolean;
    };

/** One line naming the engine, for the worker's start line and `install`. */
export function engineLine(e: WorkerEngine): string {
  return e.kind === "claude" ? `template ${e.template} (Claude Code)` : `template ${e.template} (${e.programPath})`;
}

/** The roster's template ref for one agent, as the pod serves it. */
export interface RosterTemplate {
  slug: string;
  /** The catalog version the pod installed it at; `null` = built in. */
  version: string | null;
  /**
   * The wake block the pod serves. `undefined` = this pod does not serve one
   * (older than the field); `null` = it serves none for this template.
   */
  wake: AgentWakeSpec | null | undefined;
  /**
   * The pod serves `official: true`: the template is one of Synap's official
   * ones. Anything else (false, absent: an older pod) is false.
   */
  official: boolean;
}

/**
 * The template the pod's roster names for the agent `selfAgentId`, with the
 * wake block it serves. `null` = the pod names no template for it. THROWS when
 * the roster cannot be read or does not list the agent, or serves a wake block
 * that is not one: "no template" and "could not tell" are different answers.
 */
export function rosterTemplate(rosterText: string, selfAgentId: string): RosterTemplate | null {
  let roster: {
    agents?: Array<{ agentUserId?: unknown; template?: { slug?: unknown; version?: unknown; wake?: unknown; official?: unknown } | null }>;
  };
  try {
    roster = JSON.parse(rosterText) as typeof roster;
  } catch {
    throw new Error(`the pod's agent roster could not be read: ${rosterText.slice(0, 160)}`);
  }
  if (!Array.isArray(roster?.agents)) throw new Error(`the pod's agent roster has no agents list: ${rosterText.slice(0, 160)}`);
  const self = roster.agents.find((a) => a?.agentUserId === selfAgentId);
  if (!self) throw new Error(`the pod's agent roster does not list this agent (${selfAgentId})`);
  const t = self.template;
  const slug = t?.slug;
  if (typeof slug !== "string" || !slug) return null;
  return {
    slug,
    version: typeof t!.version === "string" ? t!.version : null,
    wake: t && "wake" in t ? (t.wake == null ? null : servedWake(slug, t.wake)) : undefined,
    official: t!.official === true,
  };
}

/** The template slug the pod's roster names for the agent (see `rosterTemplate`). */
export function rosterTemplateSlug(rosterText: string, selfAgentId: string): string | null {
  return rosterTemplate(rosterText, selfAgentId)?.slug ?? null;
}

/** A wake block as the pod serves it (`AgentTemplateWake`), read strictly: it becomes a program run here. */
function servedWake(slug: string, raw: unknown): AgentWakeSpec {
  const w = raw as { program?: unknown; args?: unknown; params?: unknown; env?: { strip?: unknown } };
  const args = w?.args ?? [];
  if (typeof w?.program !== "string" || !Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    throw new Error(`the pod serves a wake block for "${slug}" that is not one (it needs a program and a list of string args)`);
  }
  const strip = Array.isArray(w.env?.strip) ? w.env!.strip.filter((x): x is string => typeof x === "string") : [];
  const params = w.params && typeof w.params === "object" ? (w.params as AgentWakeSpec["params"]) : {};
  return { program: w.program, args: args as string[], params, envStrip: strip };
}

/**
 * The engine for `agent`, from the slug the pod names and that template's wake
 * block. `searchPath` is where a bare program name is looked up (the worker's
 * PATH). Pure apart from the file system check of the program.
 */
export function engineFor(
  agent: string,
  slug: string | null,
  tpl: AgentTemplateWake | null,
  searchPath: string | undefined
): WorkerEngine {
  if (!slug) {
    throw new Error(`The pod names no agent template for "${agent}", so this computer does not know how to start it.`);
  }
  if (!tpl) {
    // The pod's built-in Claude Code template, on a synap whose catalog package predates agent templates.
    if (slug === CLAUDE_HARNESS) return { kind: "claude", template: slug };
    throw new Error(
      `The agent template "${slug}" is not in the catalog installed with this synap. Update it (npm install -g @synap-core/cli@latest), then start the worker again.`
    );
  }
  // The Claude Code adapter: the claude-code template, or any wake that starts `claude` itself.
  if (tpl.harness === CLAUDE_HARNESS || tpl.slug === CLAUDE_HARNESS || tpl.wake?.program === "claude") {
    return { kind: "claude", template: tpl.slug };
  }
  if (!tpl.wake) {
    throw new Error(`The agent template "${tpl.slug}" has no wake: nothing can start "${agent}" on a computer.`);
  }
  const program = tpl.wake.program;
  // A template names a program, never a path (the catalog refuses one): what runs is found on THIS computer's PATH.
  if (!/^[^/\\\s]+$/.test(program)) {
    throw new Error(`The agent template "${tpl.slug}" names its program as "${program}", not a bare program name: refused.`);
  }
  const programPath = findOnPath(program, searchPath, "/nonexistent");
  if (!programPath) {
    throw new Error(
      `${program} is not installed here (the "${tpl.slug}" template starts "${agent}" with it, and it is not on PATH). Install it, then start the worker again.`
    );
  }
  const unfillable = unfillableInWake(tpl.wake);
  if (unfillable) {
    throw new Error(
      `The agent template "${tpl.slug}" starts "${agent}" with a wake this synap cannot fill (${unfillable}). Update it (npm install -g @synap-core/cli@latest), then start the worker again.`
    );
  }
  return { kind: "program", template: tpl.slug, program, programPath, wake: tpl.wake };
}

/** The placeholders this CLI fills in a wake's argv: a template using another is refused when the engine is resolved. */
export const WAKE_PLACEHOLDERS: readonly string[] = ["prompt", "cwd"];

/** The first thing in a wake this CLI cannot fill (an unknown `{name}` in an arg, or a required param it never gives), else null. */
export function unfillableInWake(wake: AgentWakeSpec): string | null {
  for (const arg of wake.args) {
    for (const m of arg.matchAll(PLACEHOLDER)) {
      if (!WAKE_PLACEHOLDERS.includes(m[1])) return `the arg "${arg}" needs {${m[1]}}`;
    }
  }
  for (const [name, p] of Object.entries(wake.params)) {
    if (p?.required && !WAKE_PLACEHOLDERS.includes(name)) return `it needs the param "${name}"`;
  }
  return null;
}

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

/**
 * The argv a wake runs with: each `{name}` replaced by that param's value. A
 * placeholder the run gives no value for, or a required param left out, THROWS:
 * a half-rendered argv would run the program with a literal `{prompt}`.
 * The worker gives `{prompt}` and `{cwd}` (its --cwd: the repos folder a run
 * works in, for a program that must be told which folders it may write, e.g.
 * `--add-dir {cwd}`). The pin hashes the TEMPLATE argv, never the rendered one.
 */
export function renderWakeArgs(wake: AgentWakeSpec, values: Record<string, string>): string[] {
  for (const [name, p] of Object.entries(wake.params)) {
    if (p?.required && values[name] === undefined) throw new Error(`the wake needs the param "${name}", which this run does not give`);
  }
  return wake.args.map((arg) =>
    arg.replace(PLACEHOLDER, (_m, name: string) => {
      const v = values[name];
      if (v === undefined) throw new Error(`the wake arg "${arg}" needs {${name}}, which this run does not give`);
      return v;
    })
  );
}

/** The run's environment without the names the template strips (`spec.wake.env.strip`). */
export function stripWakeEnv(env: NodeJS.ProcessEnv, strip: readonly string[]): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of strip) delete out[name];
  return out;
}

/** The program's directory, for a service's bare PATH. */
export function programDir(e: WorkerEngine): string | undefined {
  return e.kind === "program" ? path.dirname(e.programPath) : undefined;
}

/** Agents per roster page: ~850 characters each, so a page stays far under the pod's MCP reply cap (16,000). */
export const ROSTER_PAGE = 10;

/**
 * The roster page that lists `selfAgentId`, paging `synap_list_agents` with
 * `limit`/`offset` and following `nextOffset` (backend#906: the whole roster is
 * over the pod's reply cap). A pod older than paging ignores both and answers
 * the whole roster, with no `nextOffset`: read as one page. The last page read
 * comes back when no page lists the agent, so `rosterTemplate` says so.
 */
export async function readRosterPageWithSelf(mcp: McpCallClient, selfAgentId: string): Promise<string> {
  let offset = 0;
  for (let pages = 0; pages < 100; pages++) {
    const r = await mcp.call("synap_list_agents", { limit: ROSTER_PAGE, offset });
    if (r.isError) throw new Error(`the pod's agent roster could not be read: ${r.text.slice(0, 160)}`);
    let page: { agents?: Array<{ agentUserId?: unknown }>; nextOffset?: unknown };
    try {
      page = JSON.parse(r.text) as typeof page;
    } catch {
      return r.text; // rosterTemplate names the unreadable reply
    }
    if (!Array.isArray(page?.agents) || page.agents.some((a) => a?.agentUserId === selfAgentId)) return r.text;
    if (typeof page.nextOffset !== "number" || page.nextOffset <= offset) return r.text;
    offset = page.nextOffset;
  }
  throw new Error("the pod's agent roster did not end after 100 pages");
}

/**
 * The engine of the agent this key is (`selfAgentId`): the pod's roster names
 * its template, the installed catalog says how that template wakes. A roster
 * the pod refused or that does not list the agent THROWS (never a guess).
 */
export async function resolveWorkerEngine(
  agent: string,
  mcp: McpCallClient,
  selfAgentId: string,
  searchPath: string | undefined,
  readTemplate: (slug: string) => AgentTemplateWake | null = (slug) => readAgentTemplateWake(slug)
): Promise<WorkerEngine> {
  const ref = rosterTemplate(await readRosterPageWithSelf(mcp, selfAgentId), selfAgentId);
  if (!ref) return engineFor(agent, null, null, searchPath);
  // The pod serves the block (an installed template): it is the source. A built-in template
  // (version null) or a pod older than the field serves none: this synap's catalog answers.
  const fromPod = ref.wake !== undefined && !(ref.wake === null && ref.version === null);
  const tpl: AgentTemplateWake | null = fromPod
    ? { slug: ref.slug, harness: ref.slug, wake: ref.wake ?? null }
    : readTemplate(ref.slug);
  const e = engineFor(agent, ref.slug, tpl, searchPath);
  return { ...e, version: ref.version, source: fromPod ? "pod" : "catalog", official: ref.official };
}

/**
 * Where the template's program reads its MCP server (`spec.mcp`): read from the
 * pod (`GET /api/hub/agent-templates/:slug`, the computer's key), the source,
 * never this synap's bundled catalog. The bundled copy answers only when the
 * pod cannot (`note` then says so: never a silent fallback). A pod that
 * answers "no such template" serves none: `mcp: null`, as before.
 *
 * The file is written with the run's key, so the pod's answer may name only a
 * file in the folder of the program this computer pinned (`~/.<program>/`):
 * where the key goes follows the command the person approved, never a template
 * edit alone. Another path is refused and said.
 */
export async function readRunMcp(
  slug: string,
  program: string,
  pod: Pick<AgentAddContext, "podUrl" | "computerKey" | "fetchImpl">,
  readBundled: (slug: string) => AgentTemplateWake | null = (s) => readAgentTemplateWake(s)
): Promise<{ mcp: AgentMcpSpec | null; note?: string }> {
  try {
    const mcp = parseMcpSpec(slug, (await fetchAgentTemplate(pod, slug)).mcp);
    if (mcp && !mcp.config.startsWith(`~/.${program}/`)) {
      return { mcp: null, note: `the pod's template for ${slug} names "${mcp.config}", outside ~/.${program}/ (the program this computer runs): not written` };
    }
    return { mcp };
  } catch (err) {
    if ((err as { status?: number }).status === 404) return { mcp: null };
    const bundled = readBundled(slug)?.mcp ?? null;
    return {
      mcp: bundled,
      note: `the pod could not serve ${slug}'s MCP config (${(err as Error).message}); using the copy bundled with this synap`,
    };
  }
}

// ─── the pin: what this computer agreed to run ────────────────────────────────

/** What `engine.json` records: the command this computer runs for the agent. */
export interface EnginePin {
  template: string;
  version: string | null;
  kind: WorkerEngine["kind"];
  program: string;
  /** Absolute path of the program (Claude: the worker's --claude-bin decides, so none). */
  programPath: string | null;
  args: string[];
  pinnedAt: string;
}

export function enginePinPath(home: string, agent: string): string {
  return path.join(home, ".synap", "worker", agent, "engine.json");
}

/**
 * Beside the pin: the command a start was REFUSED for (`checkEnginePin`), as
 * that start resolved it. `synap worker accept --expect <hash>` pins exactly
 * this file, never a command resolved again under another PATH.
 */
export function enginePendingPath(home: string, agent: string): string {
  return path.join(home, ".synap", "worker", agent, "engine.pending.json");
}

const writePinFile = (file: string, pin: EnginePin) => writeFileAtomic(file, `${JSON.stringify(pin, null, 2)}\n`, { mode: 0o600 });

export function pinFor(e: WorkerEngine, now: Date = new Date()): EnginePin {
  return e.kind === "claude"
    ? { template: e.template, version: e.version ?? null, kind: "claude", program: "claude", programPath: null, args: [], pinnedAt: now.toISOString() }
    : {
        template: e.template,
        version: e.version ?? null,
        kind: "program",
        program: e.program,
        programPath: e.programPath,
        args: e.wake.args,
        pinnedAt: now.toISOString(),
      };
}

const commandOf = (p: Pick<EnginePin, "kind" | "program" | "args" | "programPath">) =>
  p.kind === "claude" ? "Claude Code" : [p.programPath ?? p.program, ...p.args].join(" ");

/** Write the pin: a first run, `synap worker accept` (the person accepting what runs), or a change approved on the pod. */
export function writeEnginePin(home: string, agent: string, e: WorkerEngine, now?: Date): EnginePin {
  const pin = pinFor(e, now);
  // Atomic and 0600 even over an existing file (a bare writeFileSync applies the mode on create only).
  writePinFile(enginePinPath(home, agent), pin);
  // What runs is recorded: nothing waits to be accepted any more.
  fs.rmSync(enginePendingPath(home, agent), { force: true });
  return pin;
}

export type PinCheck =
  | { status: "pinned" | "same" }
  | { status: "version"; from: string | null; to: string | null }
  /** Only the argv changed, with a catalog update the person approved on the pod: the pin followed. */
  | { status: "accepted"; from: string; to: string };

/**
 * The pod serves this wake from an INSTALLED template (`source: "pod"`, a
 * catalog `version`) that it says is one of Synap's official ones
 * (`official: true`). Not enough alone: `checkEnginePin` also needs the
 * template's catalog version to have moved (an update the person applied on
 * the pod; an update never auto-applies) and only the argv to differ. A local
 * edit of the template on the pod moves no version, so it asks, like a
 * third-party template, a pod that does not say (older than the field), a
 * built-in template or a catalog fallback.
 */
export function wakeApprovedOnPod(e: WorkerEngine): boolean {
  return e.source === "pod" && typeof e.version === "string" && e.official === true;
}

/** A short fingerprint of a command (kind, template, program, its path, argv): what `--expect` names. */
export function wakeHash(p: Pick<EnginePin, "kind" | "template" | "program" | "programPath" | "args">): string {
  return createHash("sha256")
    .update(JSON.stringify([p.kind, p.template, p.program, p.programPath, p.args]))
    .digest("hex")
    .slice(0, 12);
}

/** The terminal command that accepts exactly the command `hash` names on this computer: it re-pins, and does nothing else. */
export const acceptCommand = (agent: string, hash: string) => `synap worker accept --agent ${agent} --expect ${hash}`;

/** A command as a person reads it in a room or a terminal: the home directory as `~`. */
export function shownCommand(command: string, home: string): string {
  return home && home !== "/" ? command.split(`${home.replace(/\/+$/, "")}/`).join("~/") : command;
}

/**
 * Before a start: the engine must be what this computer agreed to run. No pin
 * yet = the first run pins it. The same command (template, program, path,
 * argv) = runs; only the template version moved = runs, the pin follows.
 * A changed command runs unasked only when ALL hold: the kind, template,
 * program and its path are the same (only the argv changed), the template's
 * catalog version moved, and `approvedOnPod` answers true
 * (`wakeApprovedOnPod`; asked only then, so an approval check that fails stops
 * only a changed start). The pin then follows and the change is returned to be said.
 * Any other difference THROWS `WakeNotAcceptedError`, naming both commands and
 * how to accept exactly the new one. An unreadable pin also throws (never a
 * silent re-pin).
 */
export function checkEnginePin(
  home: string,
  agent: string,
  e: WorkerEngine,
  /** `cwd`: the worker's folder, shown in place of `{cwd}` in a refusal's message only (the hash stays on the template). */
  opts: { approvedOnPod?: () => boolean; now?: Date; cwd?: string } = {}
): PinCheck {
  const { now } = opts;
  const file = enginePinPath(home, agent);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    writeEnginePin(home, agent, e, now);
    return { status: "pinned" };
  }
  let pin: EnginePin;
  try {
    pin = JSON.parse(raw) as EnginePin;
  } catch {
    const want = pinFor(e, now);
    writePinFile(enginePendingPath(home, agent), want);
    throw new Error(`${file} cannot be read. Run \`${acceptCommand(agent, wakeHash(want))}\` to record what this computer runs.`);
  }
  const want = pinFor(e, now);
  const sameProgram =
    pin.template === want.template && pin.kind === want.kind && pin.program === want.program && pin.programPath === want.programPath;
  if (!sameProgram || JSON.stringify(pin.args) !== JSON.stringify(want.args)) {
    const updated = want.version !== null && pin.version !== want.version;
    if (sameProgram && updated && opts.approvedOnPod?.()) {
      writeEnginePin(home, agent, e, now);
      return { status: "accepted", from: commandOf(pin), to: commandOf(want) };
    }
    // The command this start wanted waits beside the pin: accepting it pins exactly this, by its fingerprint.
    writePinFile(enginePendingPath(home, agent), want);
    const shown = (c: string) => shownCommand(opts.cwd ? c.split("{cwd}").join(opts.cwd) : c, home);
    throw new WakeNotAcceptedError(agent, shown(commandOf(pin)), shown(commandOf(want)), wakeHash(want));
  }
  if (pin.version !== want.version) {
    writeEnginePin(home, agent, e, now);
    return { status: "version", from: pin.version, to: want.version };
  }
  fs.rmSync(enginePendingPath(home, agent), { force: true });
  return { status: "same" };
}

/** A changed wake this computer has not accepted: the old and new command, and how to accept exactly the new one. */
export class WakeNotAcceptedError extends Error {
  constructor(
    readonly agent: string,
    readonly from: string,
    readonly to: string,
    readonly hash: string
  ) {
    super(
      `This computer has not accepted ${agent}'s new command yet: ${from} → ${to}. Accept it with \`${acceptCommand(agent, hash)}\` on this computer.`
    );
    this.name = "WakeNotAcceptedError";
  }
}

/**
 * What `synap worker accept` would change, read only: the command recorded now
 * (null = nothing recorded; a record that cannot be read is named as such) and
 * the command a refused start left waiting (`enginePendingPath`), with its
 * `wakeHash`. `pending: null` = nothing waits to be accepted. THROWS when the
 * waiting record cannot be read.
 */
export function pendingWake(
  home: string,
  agent: string
): { from: string | null; pending: { pin: EnginePin; to: string; hash: string } | null } {
  const file = enginePinPath(home, agent);
  let from: string | null = null;
  if (fs.existsSync(file)) {
    try {
      from = commandOf(JSON.parse(fs.readFileSync(file, "utf8")) as EnginePin);
    } catch (err) {
      from = `a record that could not be read (${(err as Error).message})`;
    }
  }
  const pendingFile = enginePendingPath(home, agent);
  if (!fs.existsSync(pendingFile)) return { from, pending: null };
  let pin: EnginePin;
  try {
    pin = JSON.parse(fs.readFileSync(pendingFile, "utf8")) as EnginePin;
  } catch (err) {
    throw new Error(`${pendingFile} cannot be read (${(err as Error).message}): start ${agent} again to record the command it wants.`);
  }
  return { from, pending: { pin, to: commandOf(pin), hash: wakeHash(pin) } };
}

/**
 * `synap worker accept`, once the person agreed: the waiting command becomes
 * the pin, exactly as the refused start recorded it, only when it is still the
 * one `hash` names. THROWS when nothing waits or it is another command.
 */
export function acceptPendingWake(home: string, agent: string, hash: string, now: Date = new Date()): EnginePin {
  const { pending } = pendingWake(home, agent);
  if (!pending) throw new Error(`Nothing is waiting to be accepted for ${agent} on this computer.`);
  if (pending.hash !== hash) throw new Error(`The command waiting for ${agent} is ${pending.hash}, not ${hash}: nothing changed.`);
  const pin = { ...pending.pin, pinnedAt: now.toISOString() };
  writePinFile(enginePinPath(home, agent), pin);
  // Removed only while it still holds what was pinned: a start refused meanwhile for another command keeps its own.
  if (pendingWake(home, agent).pending?.hash === hash) fs.rmSync(enginePendingPath(home, agent), { force: true });
  return pin;
}
