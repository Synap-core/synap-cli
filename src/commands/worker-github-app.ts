/**
 * The worker's GitHub identity: the pod's GitHub pass, never a person.
 *
 * An unattended run has Bash, so whatever `gh` and `git push` authenticate as
 * is what a prompt injection can use. The founder's login is an org admin (it
 * can `gh pr merge --admin` past the ruleset), so a run never gets it.
 *
 * A code run's token comes from the POD (design 2763e190 G2b, plan ee2121e6
 * item C): `POST /api/hub/focus-sessions/:id/code-pass {process, epoch}` (on a
 * pod older than that name, `github-pass`, the same pass in GitHub's words) on
 * the agent's key, for the live claimed run only (its run-claim's process and
 * epoch). The pod mints, through its Control Plane, an installation token
 * narrowed to the repositories the person allowed agents to push to, valid at
 * most one hour. No App key lives on this computer. The token is kept in the
 * worker's memory only (cached until 5 min before it ends), handed to the run
 * through the broker (worker-github-broker.ts), and never logged, written to
 * state, put in a URL or in the worker's own environment.
 */

import path from "node:path";
import { clientHeader, workerRunnerHeader } from "../lib/conversation-headers.js";
import { GITHUB_PASS_HOST } from "./worker-github-broker.js";

const REFRESH_BEFORE_MS = 5 * 60_000;

export interface InstallationTokenSource {
  /** A token valid now; asks for a new one when the cached one is near its end. Throws on failure. */
  get(): Promise<string>;
}

/**
 * The pod's refusals of a GitHub pass that only the person can lift, each with
 * what they do. Any other failure (the network, a rate limit, a 5xx) is
 * transient: the launch is asked again next tick.
 */
const PERSON_LIFTS: Record<string, string> = {
  GITHUB_PUSH_NOT_GRANTED: "allow agents to push to your GitHub repositories, in pod admin",
  GITHUB_REPOS_NOT_GRANTED: "name the repositories agents may push to, in pod admin",
  GITHUB_REPOS_ONE_OWNER: "keep the repositories agents may push to under one GitHub owner, in pod admin",
  GITHUB_POD_NOT_ENROLLED: "enrol this pod with its Control Plane, which mints the GitHub tokens",
  GITHUB_NO_CONTROL_PLANE: "connect this pod to a Control Plane, which mints the GitHub tokens",
  GITHUB_MINT_REFUSED: "connect your GitHub installation on the Control Plane and check what it refused",
  /** The CLI's own code: the pod's claim names no epoch, or it has no pass door (404). */
  GITHUB_PASS_UNSUPPORTED: "update the pod: it does not hand agents GitHub passes yet",
};
/** The Control Plane's own refusals (`cpCode` of GITHUB_MINT_REFUSED) the person lifts in one known step. */
const CP_LIFTS: Record<string, string> = {
  GITHUB_MINT_DISABLED: "switch GitHub token minting on, on the Control Plane",
};

export class GithubPassError extends Error {
  constructor(
    message: string,
    /** The pod's code (`RUN_SUPERSEDED`, `GITHUB_PUSH_NOT_GRANTED`…); absent: no code (the network, an unreadable answer). */
    readonly code?: string,
    /** GITHUB_MINT_REFUSED: the Control Plane's own code (`GITHUB_MINT_DISABLED`…). */
    readonly cpCode?: string
  ) {
    super(message);
    this.name = "GithubPassError";
  }

  /** What the person does to lift this refusal; undefined when it is not theirs to lift (transient, or superseded). */
  get personLifts(): string | undefined {
    if (!this.code) return undefined;
    return (this.cpCode && this.code === "GITHUB_MINT_REFUSED" ? CP_LIFTS[this.cpCode] : undefined) ?? PERSON_LIFTS[this.code];
  }
}

/**
 * The GitHub pass of ONE run (its session, its launch's process, its claim's
 * epoch): one token at a time, asked of the pod when none is held or the held
 * one ends within 5 min (about one pass per 55 min, inside the pod's 3 per run
 * per 50 min), never two asks at once. 409 `RUN_SUPERSEDED` (another run took
 * the session over): `onSuperseded` (the worker revokes the run's broker pass)
 * and the held token is dropped. Every failure throws a {@link GithubPassError}
 * whose message carries no token.
 */
export function podPassSource(o: {
  podUrl: string;
  apiKey: string;
  sessionId: string;
  process: string;
  /** The run-claim's epoch; absent (a pod older than the claim's epoch): no pass. */
  epoch?: number;
  /** `once` for a `--once` worker, as on its other calls. */
  mode?: "once";
  onSuperseded?: () => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): InstallationTokenSource {
  const now = o.now ?? Date.now;
  const url = (d: string) => `${o.podUrl.replace(/\/+$/, "")}/api/hub/focus-sessions/${encodeURIComponent(o.sessionId)}/${d}`;
  /** `github-pass` once this pod answered that it has no `code-pass` (404): an older pod. */
  let door: "code-pass" | "github-pass" = "code-pass";
  let held: { token: string; expiresAt: number } | undefined;
  let asking: Promise<string> | undefined;

  const ask = async (): Promise<string> => {
    if (o.epoch === undefined) {
      throw new GithubPassError("this pod's run claim names no epoch, so it hands no GitHub pass", "GITHUB_PASS_UNSUPPORTED");
    }
    let res: Response;
    try {
      res = await (o.fetchImpl ?? fetch)(url(door), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${o.apiKey}`,
          "Content-Type": "application/json",
          ...clientHeader("synap-worker"),
          ...workerRunnerHeader(undefined, o.mode),
        },
        body: JSON.stringify({ process: o.process, epoch: o.epoch }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new GithubPassError(`the pod's GitHub pass door did not answer (${(err as Error).message})`);
    }
    if (res.status === 404 && door === "code-pass") {
      door = "github-pass";
      return ask();
    }
    const text = await res.text();
    let body: { host?: unknown; secret?: unknown; token?: unknown; expiresAt?: unknown; code?: unknown; cpCode?: unknown; error?: unknown; message?: unknown } | null = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: said below with the status.
    }
    if (res.ok) {
      const expiresAt = typeof body?.expiresAt === "string" ? Date.parse(body.expiresAt) : NaN;
      // The run's helpers sign in to one host: a pass for another is never handed to them.
      if (door === "code-pass" && body?.host !== GITHUB_PASS_HOST) {
        throw new GithubPassError(`the pod's pass is not for ${GITHUB_PASS_HOST}, the only code host this worker pushes to`);
      }
      const token = door === "code-pass" ? body?.secret : body?.token;
      if (typeof token !== "string" || !token || !Number.isFinite(expiresAt)) {
        throw new GithubPassError("the pod's GitHub pass carries no token");
      }
      held = { token, expiresAt };
      return token;
    }
    const code = typeof body?.code === "string" ? body.code : res.status === 404 ? "GITHUB_PASS_UNSUPPORTED" : undefined;
    const cpCode = typeof body?.cpCode === "string" ? body.cpCode : undefined;
    if (code === "RUN_SUPERSEDED") {
      held = undefined;
      o.onSuperseded?.();
    }
    const why = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : undefined;
    throw new GithubPassError(
      `the pod refused the GitHub pass (${res.status}${code ? ` ${code}` : ""}${cpCode ? ` ${cpCode}` : ""})${why ? `: ${why.replace(/\s+/g, " ")}` : ""}`,
      code,
      cpCode
    );
  };

  return {
    get() {
      if (held && held.expiresAt - now() > REFRESH_BEFORE_MS) return Promise.resolve(held.token);
      asking ??= ask().finally(() => (asking = undefined));
      return asking;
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
 * The GH_TOKEN of a run with no GitHub pass: a value GitHub refuses ("Bad credentials").
 * `gh` takes GH_TOKEN before hosts.yml and before the keychain, so it never
 * looks up the person's keychain token (`gh:github.com`), which an empty
 * GH_CONFIG_DIR alone does not stop once a run writes any host entry there.
 */
export const NO_AGENT_GITHUB_TOKEN = "synap-no-agent-github";

/**
 * Every run's GitHub floor, with a pass or not (founder, 16 Dec 2026, decision
 * proposal 8439805b: an agent run never acts as the person's GitHub login):
 * `gh` reads an EMPTY config folder (never the person's hosts.yml), git's
 * credential-helper list is reset (the person's keychain, cache, store and
 * `gh auth git-credential` helpers, URL-scoped ones included, are never
 * asked), `gh` holds a token GitHub refuses (never the person's keychain one),
 * git never prompts or asks an askpass program (`core.askPass` included), and
 * git over ssh has no key. The person's GH_TOKEN, GITHUB_TOKEN and
 * SSH_AUTH_SOCK never pass (workerEnv's allowlist). A run with a pass
 * ({@link githubRunEnv}) gets the pass's token instead.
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
 * The environment that makes `gh` AND `git push` (https) act as the run's GitHub pass for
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
