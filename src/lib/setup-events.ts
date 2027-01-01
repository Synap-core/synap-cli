/**
 * `--events` on `synap login` and `synap init`: a setup another program runs
 * (the desktop app), with no terminal. Each step is ONE JSON object on one line
 * of stdout; every human line goes to stderr. The person approves in a browser:
 * the program shows `code` and opens its `url`.
 *
 * No key, account token or device code is ever in an event: who holds the
 * device code collects the keys. The types below are the whole contract, and
 * each event is built field by field, never from an answer passed along.
 */

import { reserveStdoutForJson } from "./init-output.js";

export interface SetupAccountPod {
  name: string;
  url: string;
  /** ready | provisioning | pod-unavailable, as the control plane says it. */
  state: string;
  role: string;
}

export type SetupEvent =
  /** Show this code, open this link; it stops working at `expiresAt`. */
  | { event: "code"; for: "account" | "computer"; userCode: string; url: string; expiresAt: string }
  /** Who signed in, and where the account stands (`GET /me/account-state`). */
  | { event: "account"; email: string; state: string; pods: SetupAccountPod[] }
  /** The person said yes: this computer's name, and the agents approved with it. */
  | { event: "approved"; computer: string; agents: string[] }
  /** The background service: installed | not-installed | failed. */
  | { event: "service"; state: string }
  /** A page the person must open to finish (a switch only they can turn on). */
  | { event: "open"; url: string }
  /** The end: everything asked was done as far as `exitCode` says (`synap init --help`). */
  | { event: "done"; exitCode: number; podUrl?: string; connected?: string[]; notApproved?: string[]; failed?: string[] }
  /** The end: it stopped, and why, in one line for the person. */
  | { event: "failed"; exitCode: number; line: string };

export type EmitSetupEvent = (e: SetupEvent) => void;

/** Take stdout for the events, for the rest of the run. */
export function setupEventWriter(): EmitSetupEvent {
  const write = reserveStdoutForJson();
  return (e) => write(JSON.stringify(e) + "\n");
}

/** When a code that lives `seconds` from now stops working. */
export const expiresAtFrom = (seconds: number, now = Date.now()): string => new Date(now + seconds * 1000).toISOString();
