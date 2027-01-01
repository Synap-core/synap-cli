/**
 * CLI Authentication Module
 *
 * `synap login` = the CP's RFC 8628 device grant, as its public client
 * `synap-cli` (one CP device grant, K2, founder 19 Dec 2026; see login()):
 * 1. POST ${CP}/oauth/device/authorize {client_id} → device_code, user_code,
 *    request_id (the handle of the sign-in page link), interval, expires_in
 * 2. Show `${LANDING_URL}/cli?request=<request_id>` and the code: the person
 *    signs in, types the code, and may pick a pod
 * 3. Poll POST ${CP}/oauth/token (grant_type device_code) until the CP issues
 *    this CLI its own session (access_token) + who signed in + the pod
 * 4. Store it in ~/.synap/credentials.json (0600)
 *
 * A control plane from before the merge refuses the client
 * (`unauthorized_client`): login() then runs the old poll flow
 * (`/auth/cli-request`, legacyLogin) — kept for one minor version, like the
 * CP's aliases.
 *
 * (waitForPodCallback below still uses a localhost server — that's the separate
 * managed-pod provisioning path, not login.)
 */

import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { openExternalUrl } from "./safe-open.js";
import fs from "node:fs";
import { ensureSecretDir, writeSecretFile } from "./atomic-file.js";
import path from "node:path";
import os from "node:os";

export const CP_URL =
  process.env.SYNAP_CP_URL || "https://api.synap.live";
/**
 * The managed control plane's public MCP connector (decision 7c31a585,
 * 2026-10-30): what a person pastes into claude.ai, ChatGPT or any OAuth MCP
 * client. A self-hosted control plane keeps `<cp>/mcp` (`mcpConnectorUrl`).
 */
export const MANAGED_MCP_URL = "https://mcp.synap.live";

/** The connector URL of a control plane: the managed one's public host, else `<cp>/mcp`. */
export function mcpConnectorUrl(cpOrigin: string): string {
  const origin = cpOrigin.replace(/\/$/, "");
  return origin === "https://api.synap.live" ? MANAGED_MCP_URL : `${origin}/mcp`;
}
const LANDING_URL =
  process.env.SYNAP_LANDING_URL || "https://synap.live";

/**
 * How long a CLI login request lives on the CP (CLI_AUTH_TTL_SECONDS in
 * synap-control-plane-api/src/lib/cli-auth.ts). Used only when the CP does not
 * send `expiresAt`. Sign-in may happen on another device (a box over SSH), so
 * the CLI waits as long as the request lives, not a couple of minutes.
 */
const CLI_LOGIN_REQUEST_TTL_MS = 15 * 60_000;

const CREDENTIALS_DIR = path.join(os.homedir(), ".synap");
const CREDENTIALS_FILE = path.join(CREDENTIALS_DIR, "credentials.json");

export interface StoredCredentials {
  token: string;
  expiresAt: string;
  userId: string;
  email: string;
  /** ID of the pod the user chose during the web auth flow (optional). */
  podId?: string;
  /** URL of the pod the user chose during the web auth flow (optional). */
  podUrl?: string;
}

// ─── Credential Storage ────────────────────────────────────────────────────

function ensureCredentialsDir(): void {
  ensureSecretDir(CREDENTIALS_DIR);
}

function writeCredentials(creds: StoredCredentials): void {
  ensureCredentialsDir();
  writeSecretFile(CREDENTIALS_FILE, JSON.stringify(creds, null, 2));
}

export function getStoredToken(): StoredCredentials | null {
  try {
    if (!fs.existsSync(CREDENTIALS_FILE)) return null;
    const raw = fs.readFileSync(CREDENTIALS_FILE, "utf-8");
    return JSON.parse(raw) as StoredCredentials;
  } catch {
    return null;
  }
}

/** True if local expiry timestamp has passed (does NOT call the server). */
export function isTokenLocallyExpired(creds: StoredCredentials): boolean {
  return new Date(creds.expiresAt) < new Date();
}

export function logout(): void {
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      fs.unlinkSync(CREDENTIALS_FILE);
    }
  } catch {
    // ignore
  }
}

// ─── Session Validation ────────────────────────────────────────────────────

export async function isLoggedIn(): Promise<{
  valid: boolean;
  email?: string;
  userId?: string;
}> {
  const creds = getStoredToken();
  if (!creds) return { valid: false };

  try {
    const res = await fetch(`${CP_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${creds.token}` },
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      // Server explicitly rejects token — clean up
      logout();
      return { valid: false };
    }

    const data = (await res.json()) as {
      user: { id: string; email: string };
    };

    // Extend local expiry by 7 days from now — keeps the token alive as long
    // as the server is still accepting it (avoids false "expired" deletions)
    writeCredentials({
      ...creds,
      email: data.user.email,
      userId: data.user.id,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    });

    return { valid: true, email: data.user.email, userId: data.user.id };
  } catch {
    // Network error — keep token, report as invalid for this call only
    return { valid: false };
  }
}

// ─── Token-based Login (headless / server) ─────────────────────────────────

/**
 * Store a manually provided API token (Better Auth session token).
 * Validates against the CP before saving.
 *
 * Not wired to any command: `synap login` has no --token flag (it uses the
 * device-approval flow below, which works from a box without a browser).
 */
export async function loginWithToken(token: string): Promise<StoredCredentials | null> {
  const res = await fetch(`${CP_URL}/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) return null;

  const data = (await res.json()) as { user: { id: string; email: string } };
  const creds: StoredCredentials = {
    token,
    email: data.user.email,
    userId: data.user.id,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  };
  writeCredentials(creds);
  return creds;
}

// ─── Browser Login Flow ────────────────────────────────────────────────────

/**
 * Best effort: try to open a browser on THIS machine. Never throws, never
 * blocks long. Callers print the URL first, so a box with no browser (SSH,
 * a server) still has the one instruction it needs.
 */
export function openBrowser(url: string): boolean {
  // argv only, http(s) only, no headless-Linux attempt — `safe-open.ts`.
  return openExternalUrl(url);
}

/** The CP's public OAuth client for `synap login` (CP lib/oauth.ts). */
export const CLI_OAUTH_CLIENT_ID = "synap-cli";
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** What `POST /oauth/device/authorize` answers (RFC 8628 §3.2 + `request_id`). */
interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri?: string;
  /** synap-cli only: the handle of the sign-in page link. */
  request_id?: string;
  expires_in?: number;
  interval?: number;
}

/** The CP's token answer for `synap-cli`: its own session + who signed in. */
interface DeviceSessionToken {
  access_token: string;
  expires_in?: number;
  synap?: {
    email?: string;
    user_id?: string;
    expires_at?: string;
    pod_id?: string;
    pod_url?: string;
  };
}

/**
 * Start the device grant. `"unsupported"`: this control plane predates the one
 * device grant (it refuses the client, or has no such door) — the caller runs
 * the old flow. null: it could not be started.
 */
export async function startDeviceLogin(
  fetchImpl: typeof fetch = fetch
): Promise<DeviceAuthorization | "unsupported" | null> {
  let res: Response;
  try {
    res = await fetchImpl(`${CP_URL}/oauth/device/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: CLI_OAUTH_CLIENT_ID }),
      signal: AbortSignal.timeout(15000),
    });
    // empty-ok: an unreachable control plane means the sign-in could not start (null), and login()'s caller says "Sign-in timed out or failed" with how to retry
  } catch {
    return null;
  }
  // empty-ok: an unparsable answer is judged by its status below: an error status stays a failure, a 2xx without a device_code is refused (null)
  const body = (await res.json().catch(() => null)) as
    | (Partial<DeviceAuthorization> & { error?: string })
    | null;
  if (!res.ok) {
    if (res.status === 404) return "unsupported";
    if (body?.error === "unauthorized_client" || body?.error === "invalid_client") return "unsupported";
    return null;
  }
  if (!body?.device_code || !body.user_code) return null;
  return body as DeviceAuthorization;
}

/** The CLI's credentials from the CP's token answer. Pure. */
export function credentialsFromDeviceToken(t: DeviceSessionToken): StoredCredentials | null {
  const s = t.synap ?? {};
  if (!t.access_token || !s.email || !s.user_id) return null;
  const expiresAt =
    s.expires_at ??
    new Date(Date.now() + (t.expires_in ?? 7 * 24 * 60 * 60) * 1000).toISOString();
  return {
    token: t.access_token,
    email: s.email,
    userId: s.user_id,
    expiresAt,
    ...(s.pod_id ? { podId: s.pod_id } : {}),
    ...(s.pod_url ? { podUrl: s.pod_url } : {}),
  };
}

/** The active pod's host, shown on the sign-in page ("your CLI uses <pod>"). */
async function activePodLabel(): Promise<string> {
  try {
    const { listPodProfiles } = await import("./pod.js");
    const active = listPodProfiles().find((p) => p.active);
    if (active?.config.podUrl) return new URL(active.config.podUrl).host;
  } catch {
    // no active pod / unreadable config — the page falls back to account-only
  }
  return "";
}

export interface LoginDeps {
  /** Shows the code and the link in place of this terminal (and opens no browser). */
  onCode?: (c: { userCode: string; url: string; expiresIn: number }) => void;
}

/** Print the link and the code: THE instruction (works from any device). */
function showSignIn(approveUrl: string, userCode: string, expiresIn: number, deps: LoginDeps): void {
  if (deps.onCode) return deps.onCode({ userCode, url: approveUrl, expiresIn });
  console.log(`\n  Open this link on any device and enter the code:\n`);
  console.log(`      ${approveUrl}`);
  console.log(`      Code: ${userCode}\n`);
  openBrowser(approveUrl);
}

/**
 * Sign this CLI in to the control plane: the RFC 8628 device grant, as the
 * public client `synap-cli`.
 *
 * The link goes to the LANDING host (`LANDING_URL`, a CLI concern: the CP's
 * `verification_uri` is its admin dashboard's /device page, which also accepts
 * the code but offers no pod choice). It names the request by `request_id`,
 * never by the code: the person types the code this terminal shows, so a
 * forwarded link alone approves nothing.
 *
 * Returns null on timeout / denied / failure (callers print their own
 * guidance).
 */
export async function login(deps: LoginDeps = {}): Promise<StoredCredentials | null> {
  const started = await startDeviceLogin();
  if (started === "unsupported") return legacyLogin(deps);
  if (!started) return null;

  const podLabel = await activePodLabel();
  const approveUrl = started.request_id
    ? `${LANDING_URL}/cli?request=${encodeURIComponent(started.request_id)}` +
      (podLabel ? `&pod=${encodeURIComponent(podLabel)}` : "")
    : started.verification_uri ?? `${LANDING_URL}/cli`;
  showSignIn(approveUrl, started.user_code, started.expires_in ?? CLI_LOGIN_REQUEST_TTL_MS / 1000, deps);

  const { pollForApproval } = await import("./approval-poll.js");
  try {
    const creds = await pollForApproval<StoredCredentials | null>({
      url: `${CP_URL}/oauth/token`,
      method: "POST",
      body: JSON.stringify({
        grant_type: DEVICE_CODE_GRANT,
        device_code: started.device_code,
        client_id: CLI_OAUTH_CLIENT_ID,
      }),
      readErrorBodies: true,
      transientStatuses: [429],
      intervalMs: (started.interval ?? 5) * 1000,
      timeoutMs: started.expires_in ? started.expires_in * 1000 : CLI_LOGIN_REQUEST_TTL_MS,
      isApproved: (d) => typeof (d as { access_token?: unknown }).access_token === "string",
      isRejected: (d) => {
        const e = (d as { error?: string }).error;
        return (
          e === "access_denied" ||
          e === "expired_token" ||
          e === "invalid_grant" ||
          e === "invalid_client" ||
          e === "unauthorized_client"
        );
      },
      // RFC 8628 §3.5: slow_down adds 5 s to the interval for the rest of the wait.
      nextIntervalMs: (d, current) =>
        (d as { error?: string }).error === "slow_down" ? current + 5000 : current,
      onApproved: (d) => credentialsFromDeviceToken(d as DeviceSessionToken),
    });
    if (!creds) return null;
    writeCredentials(creds);
    return creds;
    // empty-ok: the poll throws on timeout or denial; null means "not signed in" and login()'s caller says "Sign-in timed out or failed"
  } catch {
    return null;
  }
}

/**
 * The OLD login flow, for a control plane from before the one device grant
 * (`POST /auth/cli-request` + `GET /auth/cli-request/<id>`). Kept for one
 * minor version, like the CP's aliases; remove both together.
 */
async function legacyLogin(deps: LoginDeps): Promise<StoredCredentials | null> {
  const { pollForApproval } = await import("./approval-poll.js");

  // 1. Create the login request on the CP (unauthenticated).
  let created: { requestId: string; pollSecret: string; userCode: string; expiresAt?: string };
  try {
    const res = await fetch(`${CP_URL}/auth/cli-request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    created = (await res.json()) as typeof created;
  } catch {
    return null;
  }

  const { requestId, pollSecret, userCode } = created;
  if (!requestId || !pollSecret || !userCode) return null;
  const expiresAtMs = created.expiresAt ? Date.parse(created.expiresAt) : NaN;
  const waitMs =
    Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()
      ? expiresAtMs - Date.now()
      : CLI_LOGIN_REQUEST_TTL_MS;

  const podLabel = await activePodLabel();
  const approveUrl =
    `${LANDING_URL}/cli?request=${encodeURIComponent(requestId)}` +
    (podLabel ? `&pod=${encodeURIComponent(podLabel)}` : "");
  showSignIn(approveUrl, userCode, waitMs / 1000, deps);

  // 3. Poll for approval — the payload IS the StoredCredentials.
  try {
    const creds = await pollForApproval<StoredCredentials>({
      url: `${CP_URL}/auth/cli-request/${requestId}`,
      headers: { Authorization: `Bearer ${pollSecret}` },
      timeoutMs: waitMs,
      isApproved: (d) => (d as { status?: string }).status === "approved",
      isRejected: (d) => {
        const s = (d as { status?: string }).status;
        return s === "denied" || s === "expired";
      },
      onApproved: (d) => {
        const p = d as {
          token: string;
          email: string;
          userId: string;
          expiresAt?: string;
          podId?: string;
          podUrl?: string;
        };
        return {
          token: p.token,
          email: p.email,
          userId: p.userId,
          expiresAt:
            p.expiresAt ||
            new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          ...(p.podId ? { podId: p.podId } : {}),
          ...(p.podUrl ? { podUrl: p.podUrl } : {}),
        };
      },
    });
    writeCredentials(creds);
    return creds;
  } catch {
    // Timed out or denied — callers print their own guidance.
    return null;
  }
}

// ─── Pod Provisioning Callback ────────────────────────────────────────────────
//
// Used by `synap init` Path C (managed pod) to resume after a user creates a
// pod on synap.live. The CLI opens:
//   https://synap.live/account/pod/provision?cli_callback=http://localhost:PORT/callback
// The landing page redirects back to:
//   http://localhost:PORT/callback?state=…&podUrl=https://...&workspaceId=...
// (it keeps the callback's own query and sets podUrl/workspaceId on it).

export interface PodCallbackResult {
  podUrl: string;
  workspaceId?: string;
}

export type PodCallbackVerdict =
  | { ok: true; result: PodCallbackResult }
  | { ok: false; status: 400 | 403; reason: string };

/**
 * Judge one hit on the loopback `/callback`. The URL it carries becomes THE pod
 * this CLI signs in to and writes into every agent config, and anything that
 * reaches 127.0.0.1:<port> during the wait can hit it (a local process, or a
 * web page that finds the port). So it must carry the `state` this CLI put in
 * `cli_callback` (only the provision page it opened has it), and the pod URL
 * must be https. A refused hit does not end the wait.
 */
export function judgePodCallback(url: URL, expectedState: string): PodCallbackVerdict {
  const state = url.searchParams.get("state") ?? "";
  const a = Buffer.from(state);
  const b = Buffer.from(expectedState);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, status: 403, reason: "This link was not opened by the Synap CLI waiting here." };
  }
  let pod: URL;
  try {
    pod = new URL(url.searchParams.get("podUrl") ?? "");
  } catch {
    return { ok: false, status: 400, reason: "The pod address is missing or not a URL." };
  }
  if (pod.protocol !== "https:" || pod.username || pod.password) {
    return { ok: false, status: 400, reason: "The pod address must be a plain https URL." };
  }
  const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
  return { ok: true, result: { podUrl: pod.origin, workspaceId } };
}

export async function waitForPodCallback(
  timeoutMs = 300_000 // 5-minute window
): Promise<PodCallbackResult | null> {
  const expectedState = randomBytes(24).toString("base64url");
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost`);

      if (url.pathname === "/callback") {
        const verdict = judgePodCallback(url, expectedState);
        if (!verdict.ok) {
          res.writeHead(verdict.status, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(verdict.reason);
          return; // keep waiting for the real one
        }

        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!DOCTYPE html>
<html>
<head><title>Synap CLI</title></head>
<body style="font-family: system-ui, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0a0a0a; color: #e5e5e5;">
  <div style="text-align: center;">
    <h1 style="font-size: 24px; margin-bottom: 8px;">Pod connected</h1>
    <p style="color: #888;">You can close this window and return to the terminal.</p>
  </div>
</body>
</html>`);

        cleanup();
        resolve(verdict.result);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        cleanup();
        resolve(null);
        return;
      }

      const port = addr.port;
      const callbackUrl = `http://localhost:${port}/callback?state=${expectedState}`;
      const provisionUrl = `${LANDING_URL}/account/pod/provision?cli_callback=${encodeURIComponent(callbackUrl)}`;

      console.log(`\n  Open this link to create your pod:\n`);
      console.log(`  ${provisionUrl}\n`);
      openBrowser(provisionUrl);
    });

    const timeout = setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timeout);
      try {
        server.close();
      } catch {
        // ignore
      }
    }
  });
}

// ─── CP API Helpers ────────────────────────────────────────────────────────

export function getCpUrl(): string {
  return CP_URL;
}

/** One pod as the CP's `GET /pods` lists it (routes/pods.ts, `podUrl(pod)`). */
export interface Pod {
  id: string;
  subdomain: string;
  customDomain: string | null;
  status: string;
  podUrl?: string;
}

/**
 * The pod's public URL. The CP sends it as `podUrl`; when absent, derive it the
 * way the CP does (lib/pod-public-url.ts): the custom domain wins over
 * `<subdomain>.synap.live`. Reading a non-existent `url` field here once sent
 * a custom-domain pod (pod.antoinesrvt.synap.live) to perso.synap.live.
 */
export function podUrlOf(pod: Pick<Pod, "podUrl" | "customDomain" | "subdomain">): string {
  if (pod.podUrl) return pod.podUrl.replace(/\/+$/, "");
  return pod.customDomain ? `https://${pod.customDomain}` : `https://${pod.subdomain}.synap.live`;
}

export async function listPods(token: string): Promise<Pod[]> {
  const res = await fetch(`${CP_URL}/pods`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    throw new Error(`Failed to list pods (HTTP ${res.status})`);
  }

  const data = (await res.json()) as { pods: Pod[] };
  // Only show active/provisioning pods — not deleted/archived
  return (data.pods ?? []).filter(
    (p) => p.status === "active" || p.status === "provisioning" || p.status === "syncing_intelligence"
  );
}

