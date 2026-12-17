/**
 * synap keys request <template> | --permission <p>… — a machine asks for a
 * scoped pod key: from a template, or naming the exact grant patterns it
 * needs (2 Nov 2026), which the pod makes the request's ceiling.
 *
 * The device-flow the pod speaks (`synap-backend/.../services/key-requests.ts`):
 * file a request with this machine's own key, the person approves (or narrows)
 * it on the pod-admin page, this command collects the key once. The key is
 * written to a 0600 file and never reaches stdout unless `--print` is given.
 * A request lives 15 min on the pod, so an unanswered one is filed again until
 * `--wait` runs out: the person can approve whenever they look.
 *
 * Exit codes: 0 approved, 1 denied or refused, 2 timed out.
 */

import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import {
  resolveHubConfig,
  type HubConfig,
  hubGet,
  hubPost,
  HubError,
  HubNetworkError,
} from "../lib/hub-client.js";
import { writeFileAtomic } from "../lib/atomic-file.js";
import { getPodOverride, listPodProfiles } from "../lib/pod.js";

export const EXIT_APPROVED = 0;
export const EXIT_DENIED = 1;
export const EXIT_TIMED_OUT = 2;

const DEFAULT_WAIT_MS = 24 * 60 * 60 * 1000;
const MIN_POLL_S = 5;
const RETRY_S = 30;
const DEFAULT_ENV_NAME = "SYNAP_HUB_API_KEY";

export interface KeysRequestOpts {
  /** A template id. Exactly one of this and `permissions`. */
  template?: string;
  /** The exact grant patterns the key needs (`entity.company.update`, `facet.create`). */
  permissions?: string[];
  name?: string;
  expiresDays?: number;
  workspace?: string;
  out?: string;
  force?: boolean;
  print?: boolean;
  /** Duration such as 90s, 30m, 24h. Default 24h. */
  wait?: string;
  /** commander turns `--no-wait` into `wait: false`. */
  noWait?: boolean;
  envName?: string;
}

interface KeyRequestFiled {
  request_code: string;
  request_id: string;
  review_url: string;
  expires_in: number;
  interval: number;
}

interface KeyCollected {
  apiKey: string;
  keyId: string;
  keyPrefix: string;
  name: string;
  scopes: string[];
  expiresAt: string | null;
}

/** What the command needs from the outside, so the flow can run against a stub. */
export interface KeysRequestDeps {
  podUrl: string;
  post(path: string, body: unknown): Promise<unknown>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Status lines. Never the key. */
  log(line: string): void;
  /** The key itself, `--print` only. */
  printKey(key: string): void;
}

export function parseDuration(input: string): number | null {
  const m = /^(\d+)\s*(s|m|h|d)$/i.exec(input.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase() as "s"];
  return n * unit;
}

/** A pod restart, a deploy or the network: ask again, never give up on it. */
function isTransient(err: unknown): boolean {
  if (err instanceof HubNetworkError) return true;
  return err instanceof HubError && err.status >= 500;
}

function errorField(err: HubError): string | undefined {
  const b = err.body as { error?: unknown } | undefined;
  return b && typeof b.error === "string" ? b.error : undefined;
}

/** A filed request, kept beside --out so a rerun collects it instead of filing a second one. */
interface PendingRequest {
  requestId: string;
  requestCode: string;
  reviewUrl: string;
  interval: number;
  expiresAt: number;
  /** The template asked for (also kept so an older state file still reads). */
  template?: string;
  /** What was asked (`askKey`): a rerun resumes only the same ask. */
  ask?: string;
  podUrl: string;
}

/** One ask, whatever the order of its permissions: `template:<id>` or `permissions:<a,b>`. */
export function askKey(opts: Pick<KeysRequestOpts, "template" | "permissions">): string {
  if (opts.permissions) return `permissions:${[...new Set(opts.permissions)].sort().join(",")}`;
  return `template:${opts.template ?? ""}`;
}

export const statePath = (out: string) => `${out}.request`;

function loadPending(out: string | undefined, opts: KeysRequestOpts, deps: KeysRequestDeps): PendingRequest | null {
  if (!out) return null;
  let p: PendingRequest;
  try {
    p = JSON.parse(fs.readFileSync(statePath(out), "utf8")) as PendingRequest;
  } catch {
    return null;
  }
  const saved = p.ask ?? `template:${p.template ?? ""}`;
  if (saved !== askKey(opts) || p.podUrl !== deps.podUrl || p.expiresAt <= deps.now()) {
    dropPending(out);
    return null;
  }
  return p;
}

function dropPending(out: string | undefined): void {
  if (out) fs.rmSync(statePath(out), { force: true });
}

export function envLines(podUrl: string, envName: string, key: string): string {
  return `SYNAP_POD_URL=${podUrl}\n${envName}=${key}\n`;
}

/** Refuse before filing anything: an approval with nowhere to put the key wastes the person's tap. */
export function checkDestination(opts: KeysRequestOpts): string | null {
  if (opts.template && opts.permissions?.length) {
    return "Ask for a template or --permission, not both.";
  }
  if (!opts.template && !opts.permissions?.length) {
    return "Name a template (synap keys request --list-templates) or the exact permissions the key needs (--permission entity.note.read, repeatable).";
  }
  if (!opts.out && !opts.print) {
    return "Say where the key goes: --out <file> (0600 env lines) or --print (stdout).";
  }
  if (opts.noWait && !opts.out) {
    return "--no-wait needs --out: the pending request is saved beside it (<out>.request) so the same command can collect the key later.";
  }
  if (opts.out && fs.existsSync(opts.out) && !opts.force) {
    return `${opts.out} already exists. Pass --force to overwrite it.`;
  }
  return null;
}

export async function runKeysRequest(opts: KeysRequestOpts, deps: KeysRequestDeps): Promise<number> {
  const refusal = checkDestination(opts);
  if (refusal) {
    deps.log(refusal);
    return EXIT_DENIED;
  }
  const waitMs = opts.wait ? parseDuration(opts.wait) : DEFAULT_WAIT_MS;
  if (waitMs === null) {
    deps.log(`Cannot read --wait "${opts.wait}". Use a number and s, m, h or d, for example 24h.`);
    return EXIT_DENIED;
  }
  const deadline = deps.now() + waitMs;
  deps.log(`Requesting a key on ${podHost(deps.podUrl)}`);

  for (;;) {
    // 1. FILE, or resume the request saved beside --out
    let filed: KeyRequestFiled;
    const pending = loadPending(opts.out, opts, deps);
    if (pending) {
      filed = {
        request_code: pending.requestCode,
        request_id: pending.requestId,
        review_url: pending.reviewUrl,
        expires_in: 0,
        interval: pending.interval,
      };
      deps.log(`Resuming request ${pending.requestId}.`);
    } else {
      for (;;) {
        try {
          filed = (await deps.post("/keys/requests", {
            ...(opts.permissions?.length ? { permissions: opts.permissions } : { template: opts.template }),
            ...(opts.name ? { name: opts.name } : {}),
            ...(opts.expiresDays ? { expiresInDays: opts.expiresDays } : {}),
            ...(opts.workspace ? { workspaceId: opts.workspace } : {}),
          })) as KeyRequestFiled;
          break;
        } catch (err) {
          if (!isTransient(err)) {
            deps.log(`The pod refused the request: ${(err as Error).message}`);
            return EXIT_DENIED;
          }
          if (opts.noWait || deps.now() + RETRY_S * 1000 > deadline) {
            deps.log(`The pod could not be reached: ${(err as Error).message}`);
            return EXIT_TIMED_OUT;
          }
          await deps.sleep(RETRY_S * 1000);
        }
      }
      if (opts.out) {
        const state: PendingRequest = {
          requestId: filed.request_id,
          requestCode: filed.request_code,
          reviewUrl: filed.review_url,
          interval: filed.interval,
          expiresAt: deps.now() + filed.expires_in * 1000,
          ...(opts.template ? { template: opts.template } : {}),
          ask: askKey(opts),
          podUrl: deps.podUrl,
        };
        writeFileAtomic(statePath(opts.out), JSON.stringify(state), { mode: 0o600 });
      }
    }
    deps.log(`Approve the key on ${podHost(deps.podUrl)}: ${filed.review_url}`);
    deps.log(`Request ${filed.request_id}`);
    if (opts.noWait) {
      deps.log(`Saved to ${statePath(opts.out!)}. Run the same command to collect the key once it is approved.`);
      return EXIT_APPROVED;
    }

    // 2. COLLECT, polling until approved, denied or expired
    let interval = Math.max(MIN_POLL_S, Number(filed.interval) || MIN_POLL_S);
    for (;;) {
      if (deps.now() >= deadline) {
        deps.log("Timed out before the key was approved. Run this again.");
        return EXIT_TIMED_OUT;
      }
      try {
        const key = (await deps.post("/keys/requests/token", {
          request_code: filed.request_code,
        })) as KeyCollected;
        if (!key.apiKey) {
          deps.log(`Approved, but the pod's answer carried no key (fields: ${Object.keys(key).sort().join(", ")}).`);
          return EXIT_DENIED;
        }
        return deliver(opts, deps, key);
      } catch (err) {
        if (isTransient(err)) {
          await deps.sleep(Math.max(interval, RETRY_S) * 1000);
          continue;
        }
        const code = err instanceof HubError && err.status === 400 ? errorField(err) : undefined;
        if (code === "authorization_pending") {
          await deps.sleep(interval * 1000);
          continue;
        }
        if (code === "slow_down") {
          interval += 5;
          await deps.sleep(interval * 1000);
          continue;
        }
        if (code === "expired_token") {
          deps.log("The request expired unanswered. Filing a new one.");
          dropPending(opts.out);
          break; // back to the outer loop: file again
        }
        if (code === "access_denied") {
          deps.log("The request was denied.");
          dropPending(opts.out);
          return EXIT_DENIED;
        }
        deps.log(`Stopped: ${(err as Error).message}`);
        return EXIT_DENIED;
      }
    }
  }
}

function deliver(opts: KeysRequestOpts, deps: KeysRequestDeps, key: KeyCollected): number {
  if (opts.out) {
    writeFileAtomic(opts.out, envLines(deps.podUrl, opts.envName || DEFAULT_ENV_NAME, key.apiKey), {
      mode: 0o600,
    });
    deps.log(`Key ${key.keyPrefix}… written to ${opts.out} (0600).`);
  }
  dropPending(opts.out);
  if (opts.print) deps.printKey(key.apiKey);
  if (key.scopes?.length) deps.log(`Scopes: ${key.scopes.join(", ")}`);
  if (key.expiresAt) deps.log(`Expires: ${key.expiresAt}`);
  return EXIT_APPROVED;
}

// ── CLI entry points ─────────────────────────────────────────────────────────

/** The host a person recognises their pod by (`menteo-test.pod.synap.live`). */
export function podHost(podUrl: string): string {
  try {
    return new URL(podUrl).host;
  } catch {
    return podUrl;
  }
}

const normUrl = (u: string) => u.replace(/\/+$/, "").toLowerCase();

export interface KeysTargetInput {
  /** What `resolveHubConfig` answered (the saved active pod when no env key is set), or null when it threw. */
  cfg: HubConfig | null;
  /** The pod the person NAMED: `--pod`, else SYNAP_POD_URL. */
  named?: string;
  /** Saved pod profiles, to find the key issued for the named pod. */
  saved: Array<{ name: string; podUrl: string; hubApiKey: string; agentUserId?: string }>;
}

export type KeysTarget = { ok: true; cfg: HubConfig } | { ok: false; message: string };

/**
 * The pod and key a `keys request` runs against. A key request is approved by
 * the person for ONE pod, so the pod they named always wins: the resolved
 * config is used only when it is that pod, else the saved key issued for that
 * pod, else a refusal. Never another pod's key, never a silent fall back to
 * the active pod (SYNAP_POD_URL without SYNAP_HUB_API_KEY used to do both:
 * `resolveHubConfig` skips the env rung without a key).
 */
export function chooseKeysTarget({ cfg, named, saved }: KeysTargetInput): KeysTarget {
  if (!named) {
    return cfg ? { ok: true, cfg } : { ok: false, message: "No pod configured. Run: synap pods add" };
  }
  if (cfg && normUrl(cfg.podUrl) === normUrl(named)) return { ok: true, cfg };
  const profile = saved.find((p) => normUrl(p.podUrl) === normUrl(named));
  if (profile?.hubApiKey) {
    return {
      ok: true,
      cfg: {
        podUrl: profile.podUrl,
        apiKey: profile.hubApiKey,
        userId: "cli",
        agentUserId: profile.agentUserId || undefined,
      },
    };
  }
  const other = cfg ? ` The saved active pod is ${podHost(cfg.podUrl)}; its key is not sent to another pod.` : "";
  return {
    ok: false,
    message:
      `You named ${podHost(named)}, but this machine has no key saved for it.${other} ` +
      `Save one with: synap pods add (or set SYNAP_HUB_API_KEY together with SYNAP_POD_URL).`,
  };
}

async function resolveKeysTarget(): Promise<HubConfig> {
  let cfg: HubConfig | null = null;
  try {
    cfg = await resolveHubConfig({});
  } catch {
    cfg = null;
  }
  const named = getPodOverride()?.podUrl || process.env.SYNAP_POD_URL || undefined;
  const target = chooseKeysTarget({
    cfg,
    named,
    saved: listPodProfiles().map((p) => ({
      name: p.name,
      podUrl: p.config.podUrl,
      hubApiKey: p.config.hubApiKey,
      agentUserId: p.config.agentUserId,
    })),
  });
  if (!target.ok) {
    console.error(target.message);
    process.exit(EXIT_DENIED);
  }
  return target.cfg;
}

export async function keysRequest(opts: KeysRequestOpts): Promise<void> {
  const cfg = await resolveKeysTarget();
  const out = opts.out ? path.resolve(opts.out) : undefined;
  const code = await runKeysRequest(
    { ...opts, out },
    {
      podUrl: cfg.podUrl,
      post: (p, body) => hubPost(p, body, cfg),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      log: (line) => console.error(line),
      printKey: (k) => console.log(k),
    }
  );
  process.exit(code);
}

interface TemplateRow {
  id: string;
  name: string;
  description: string;
  stored: boolean;
  expiresInDays?: number | null;
}

export async function keysListTemplates(): Promise<void> {
  const cfg = await resolveKeysTarget();
  console.error(`Templates on ${podHost(cfg.podUrl)}`);
  const res = (await hubGet("/keys/templates", {}, cfg)) as { templates: TemplateRow[] };
  for (const t of res.templates) {
    const life = t.expiresInDays ? `${t.expiresInDays}d` : "no expiry";
    console.log(`${chalk.bold(t.id)}  ${t.name}  ${chalk.dim(`(${life})`)}`);
    if (t.description) console.log(`  ${chalk.dim(t.description)}`);
  }
}
