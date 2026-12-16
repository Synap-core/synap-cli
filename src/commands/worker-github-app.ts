/**
 * The worker's GitHub identity: a GitHub App installation, never a person.
 *
 * An unattended run has Bash, so whatever `gh` and `git push` authenticate as
 * is what a prompt injection can use. The founder's login is an org admin (it
 * can `gh pr merge --admin` past the ruleset); the "Synap Agent" App has no
 * administration, members or bypass permission (see docs/synap-agent-app.md).
 *
 * The App's id and private key live in an owner-only env file
 * (default ~/.config/synap-agent-app.env):
 *
 *   GITHUB_APP_ID=123456
 *   GITHUB_APP_PRIVATE_KEY_FILE=/home/me/.config/synap-agent-app.pem   (0600)
 *   GITHUB_APP_INSTALLATION_ID=7890123      # optional: the org's installation
 *
 * Each launch mints an installation token (valid 1 h, cached until 5 min
 * before it ends) and puts it in the run's GH_TOKEN. Neither the key nor a
 * token is ever logged or written to state.
 */

import { createSign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GithubAppConfig {
  appId: string;
  privateKey: string;
  installationId?: string;
}

export function defaultGithubAppFile(): string {
  return path.join(os.homedir(), ".config", "synap-agent-app.env");
}

/** `KEY=value` lines, `#` comments, optional quotes. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/**
 * `undefined`: no env file (the caller warns, loudly). Throws when the file is
 * there but unusable, so a half-set-up App never silently falls back to a
 * person's login.
 */
export function loadGithubAppConfig(file: string = defaultGithubAppFile()): GithubAppConfig | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`GitHub App file ${file} could not be read: ${(err as Error).message}`);
  }
  const env = parseEnvFile(text);
  const appId = env.GITHUB_APP_ID;
  const keyFile = env.GITHUB_APP_PRIVATE_KEY_FILE;
  if (!appId || !keyFile) throw new Error(`GitHub App file ${file} needs GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE`);
  const keyPath = keyFile.startsWith("~/") ? path.join(os.homedir(), keyFile.slice(2)) : keyFile;
  let privateKey: string;
  try {
    privateKey = fs.readFileSync(keyPath, "utf8");
  } catch (err) {
    throw new Error(`GitHub App private key ${keyPath} could not be read: ${(err as Error).message}`);
  }
  return { appId, privateKey, installationId: env.GITHUB_APP_INSTALLATION_ID || undefined };
}

/**
 * Whether `file` holds an App the worker can start with (`loadGithubAppConfig` succeeds: an id and a
 * readable key). Missing or unusable (junk, no key) is `false`: a GitHub refusal then still stands.
 */
export function githubAppUsable(file: string = defaultGithubAppFile()): boolean {
  // empty-ok: unusable is not "absent", but either way no code run starts, so the refusal stays; the worker logs why.
  try {
    return loadGithubAppConfig(file) !== undefined;
  } catch {
    return false;
  }
}

/** The files a person must keep owner-only: any that others can read. */
export function githubAppFilesTooOpen(file: string = defaultGithubAppFile()): string[] {
  const open: string[] = [];
  const check = (f: string) => {
    try {
      if ((fs.statSync(f).mode & 0o077) !== 0) open.push(f);
    } catch {
      /* missing: loadGithubAppConfig reports it */
    }
  };
  check(file);
  try {
    const keyFile = parseEnvFile(fs.readFileSync(file, "utf8")).GITHUB_APP_PRIVATE_KEY_FILE;
    if (keyFile) check(keyFile.startsWith("~/") ? path.join(os.homedir(), keyFile.slice(2)) : keyFile);
  } catch {
    /* unreadable: loadGithubAppConfig reports it */
  }
  return open;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** The App JWT (RS256): 10 minutes at most, issued 60 s in the past for clock skew. */
export function signAppJwt(appId: string, privateKey: string, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: appId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

const API = "https://api.github.com";
const REFRESH_BEFORE_MS = 5 * 60_000;

export interface InstallationTokenSource {
  /** A token valid now; mints a new one when the cached one is near its end. Throws on failure. */
  get(): Promise<string>;
}

export function createInstallationTokenSource(
  config: GithubAppConfig,
  o: { fetchImpl?: typeof fetch; now?: () => number } = {}
): InstallationTokenSource {
  const doFetch = o.fetchImpl ?? fetch;
  const now = o.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | undefined;
  let installationId = config.installationId;

  const call = async (method: string, url: string): Promise<unknown> => {
    const res = await doFetch(`${API}${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${signAppJwt(config.appId, config.privateKey, now())}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "synap-worker",
      },
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${url} answered ${res.status}`);
    return res.json();
  };

  return {
    async get() {
      if (cached && cached.expiresAt - now() > REFRESH_BEFORE_MS) return cached.token;
      if (!installationId) {
        const list = (await call("GET", "/app/installations")) as Array<{ id: number }>;
        if (!Array.isArray(list) || list.length !== 1) {
          throw new Error(
            `the App has ${Array.isArray(list) ? list.length : "an unreadable number of"} installations — set GITHUB_APP_INSTALLATION_ID`
          );
        }
        installationId = String(list[0].id);
      }
      const r = (await call("POST", `/app/installations/${installationId}/access_tokens`)) as {
        token?: string;
        expires_at?: string;
      };
      if (!r.token || !r.expires_at) throw new Error("GitHub answered no installation token");
      cached = { token: r.token, expiresAt: Date.parse(r.expires_at) };
      return r.token;
    },
  };
}

export interface GithubRunEnv {
  /** A token valid at launch: what a caller that skips the helpers (an absolute /usr/bin/gh) gets for its first hour. */
  token: string;
  /** The worker's token broker socket (worker-github-broker.ts). */
  sock: string;
  /** This run's pass at the broker (`TokenBroker.admit`): the broker hands tokens only to a pass it still admits. */
  pass?: string;
  /** Holds the `gh` wrapper and the git credential helper; first on the run's PATH. */
  binDir: string;
  gitHelper: string;
  /** An EMPTY folder: `gh` never reads the person's hosts.yml. */
  ghConfigDir: string;
}

/**
 * What git runs for ssh in every run: no key file (an explicit IdentityFile
 * means no default ~/.ssh/id_*), no agent, no ~/.ssh/config (its keys, its
 * keychain), never a prompt. Git over ssh can never sign in with the person's
 * keys. A plain `ssh` (to the devbox) is not git's and is left alone.
 */
export const RUN_GIT_SSH_COMMAND =
  "ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -o IdentityFile=/dev/null -o BatchMode=yes";

/**
 * The GH_TOKEN of a run with no App: a value GitHub refuses ("Bad credentials").
 * `gh` takes GH_TOKEN before hosts.yml and before the keychain, so it never
 * looks up the person's keychain token (`gh:github.com`), which an empty
 * GH_CONFIG_DIR alone does not stop once a run writes any host entry there.
 */
export const NO_AGENT_GITHUB_TOKEN = "synap-no-agent-github";

/**
 * Every run's GitHub floor, App or not (founder, 16 Dec 2026, decision
 * proposal 8439805b: an agent run never acts as the person's GitHub login):
 * `gh` reads an EMPTY config folder (never the person's hosts.yml), git's
 * credential-helper list is reset (the person's keychain, cache, store and
 * `gh auth git-credential` helpers, URL-scoped ones included, are never
 * asked), `gh` holds a token GitHub refuses (never the person's keychain one),
 * git never prompts or asks an askpass program (`core.askPass` included), and
 * git over ssh has no key. The person's GH_TOKEN, GITHUB_TOKEN and
 * SSH_AUTH_SOCK never pass (workerEnv's allowlist). The App path
 * ({@link githubRunEnv}) replaces the token with the App's.
 */
export function runIsolationEnv(ghConfigDir: string): NodeJS.ProcessEnv {
  return {
    GH_CONFIG_DIR: ghConfigDir,
    GH_TOKEN: NO_AGENT_GITHUB_TOKEN,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_SSH_COMMAND: RUN_GIT_SSH_COMMAND,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
  };
}

/**
 * Every key a run's GitHub floor may set ({@link runIsolationEnv}, {@link githubRunEnv}, PATH aside):
 * re-applied over anything that edits a run's env afterwards (a program engine's `env.strip`).
 */
export const RUN_GITHUB_FLOOR_KEYS = [
  "GH_CONFIG_DIR",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GIT_TERMINAL_PROMPT",
  "GIT_ASKPASS",
  "GIT_SSH_COMMAND",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_KEY_1",
  "GIT_CONFIG_VALUE_1",
  "SYNAP_GH_SOCK",
  "SYNAP_GH_RUN",
] as const;

/** `env` with the GitHub floor of `full` (the run's env before any edit) put back: no edit removes or changes it. */
export function withGithubFloor(env: NodeJS.ProcessEnv, full: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of RUN_GITHUB_FLOOR_KEYS) {
    if (full[k] === undefined) delete out[k];
    else out[k] = full[k];
  }
  return out;
}

/** Whether a `.netrc` text names github.com: git over https reads it with no credential helper. */
export function netrcNamesGithub(text: string): boolean {
  return /\bmachine\s+(?:[\w.-]+\.)?github\.com\b/i.test(text);
}

/**
 * The environment that makes `gh` AND `git push` (https) act as the App for
 * the whole run: both ask the broker for a fresh token each time, and the
 * credential-helper list is reset first, so a helper holding a person's login
 * is never asked. Built on {@link runIsolationEnv}.
 */
export function githubRunEnv(g: GithubRunEnv, basePath: string | undefined): NodeJS.ProcessEnv {
  return {
    ...runIsolationEnv(g.ghConfigDir),
    PATH: [g.binDir, basePath].filter(Boolean).join(path.delimiter),
    SYNAP_GH_SOCK: g.sock,
    ...(g.pass ? { SYNAP_GH_RUN: g.pass } : {}),
    GH_TOKEN: g.token,
    GITHUB_TOKEN: g.token,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: `!${g.gitHelper}`,
  };
}
