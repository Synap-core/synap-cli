/**
 * `synap login --events`: sign in to the Synap account and say where it stands,
 * for the program that runs it. It stops there: connecting this computer to a
 * pod is `synap init --events --pod-url <url>`, its own approval on that pod.
 */

import { CP_URL, getStoredToken, isLoggedIn, login } from "../lib/auth.js";
import { expiresAtFrom, setupEventWriter, type EmitSetupEvent, type SetupAccountPod } from "../lib/setup-events.js";

/** The account's state and pods. THROWS when they could not be read: that is never "no pod". */
async function readAccountState(token: string): Promise<{ state: string; pods: SetupAccountPod[] }> {
  let res: Response;
  try {
    res = await fetch(`${CP_URL}/me/account-state`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error("Synap Cloud did not answer. Try again.");
  }
  // empty-ok: a body that is not JSON is refused below, with the status
  const body = (await res.json().catch(() => null)) as { state?: unknown; pods?: unknown } | null;
  if (!res.ok || typeof body?.state !== "string" || !Array.isArray(body.pods)) {
    throw new Error(`Synap Cloud could not say which pods are yours (HTTP ${res.status}). Try again.`);
  }
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    state: body.state,
    pods: (body.pods as Array<Record<string, unknown>>).map((p) => ({ name: text(p.name), url: text(p.origin), state: text(p.state), role: text(p.role) })),
  };
}

export async function loginEvents(emit: EmitSetupEvent = setupEventWriter()): Promise<number> {
  const fail = (line: string) => {
    emit({ event: "failed", exitCode: 1, line });
    return 1;
  };
  const signedIn = (await isLoggedIn()).valid ? getStoredToken() : null;
  const creds =
    signedIn ??
    (await login({
      onCode: ({ userCode, url, expiresIn }) => emit({ event: "code", for: "account", userCode, url, expiresAt: expiresAtFrom(expiresIn) }),
    }));
  if (!creds) return fail("You are not signed in: it was refused, or the code ran out. Start again.");
  try {
    const { state, pods } = await readAccountState(creds.token);
    emit({ event: "account", email: creds.email, state, pods });
  } catch (err) {
    return fail((err as Error).message);
  }
  emit({ event: "done", exitCode: 0 });
  return 0;
}
