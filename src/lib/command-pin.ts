/**
 * What this computer agreed to run for a command the POD describes: a record of
 * the program, its absolute path and its arguments, compared before each start.
 * One rule, two uses, each with its own files: an agent's wake
 * (`commands/worker-engine.ts`) and reopening a conversation (`lib/reopen.ts`).
 * A yes for one is never a yes for the other: `kind` is in the fingerprint.
 */

import { createHash } from "node:crypto";
import { recordedRun, type AgentRunSpec } from "./agent-run.js";
import { writeFileAtomic } from "./atomic-file.js";

export interface CommandPin {
  kind: string;
  template: string;
  /** The template's catalog version; null = built in, or not said. */
  version: string | null;
  program: string;
  /** Absolute path of the program (null: something else decides where it is). */
  programPath: string | null;
  args: string[];
  /** A reopen's rule for the conversation id; a wake has none. */
  idPattern?: string;
  /** What a wake's template says of each run (`recordedRun`); absent when it says nothing. */
  run?: AgentRunSpec;
  pinnedAt: string;
}

/** Atomic and 0600 even over an existing file (a bare writeFileSync applies the mode on create only). */
export function writeCommandPin(file: string, pin: CommandPin): void {
  writeFileAtomic(file, `${JSON.stringify(pin, null, 2)}\n`, { mode: 0o600 });
}

/** A short fingerprint of a command (kind, template, program, its path, argv): what `--expect` names. */
export function commandHash(p: Pick<CommandPin, "kind" | "template" | "program" | "programPath" | "args" | "idPattern" | "run">): string {
  return createHash("sha256")
    .update(JSON.stringify([p.kind, p.template, p.program, p.programPath, p.args, ...(p.idPattern === undefined ? [] : [p.idPattern]), ...(p.run === undefined ? [] : [recordedRun(p.run)])]))
    .digest("hex")
    .slice(0, 12);
}

/**
 * The pod serves this command from an INSTALLED template (`source: "pod"`, a
 * catalog `version`) that it says is one of Synap's official ones. Not enough
 * alone: {@link compareCommandPin} also needs the version to have moved.
 */
export function officialOnPod(t: { source?: string; version?: string | null; official?: boolean }): boolean {
  return t.source === "pod" && typeof t.version === "string" && t.official === true;
}

/**
 * `same` = the recorded command. `version` = the same command from another
 * template version. `update` = only the arguments changed, with a catalog
 * update of an official template the person applied (`approvedOnPod`, asked only
 * then, so a check that fails stops only a changed start). `changed` = anything
 * else: the person has to say yes again. A changed `run` is always that, one
 * added to an agent already accepted included: "official" and "new version" are
 * the pod's word, which nothing here checks.
 */
export function compareCommandPin(pin: CommandPin, want: CommandPin, approvedOnPod?: () => boolean): "same" | "version" | "update" | "changed" {
  const sameProgram =
    pin.template === want.template && pin.kind === want.kind && pin.program === want.program && pin.programPath === want.programPath;
  if (JSON.stringify(pin.run) !== JSON.stringify(want.run)) return "changed";
  if (!sameProgram || JSON.stringify(pin.args) !== JSON.stringify(want.args) || pin.idPattern !== want.idPattern) {
    const updated = want.version !== null && pin.version !== want.version;
    return sameProgram && updated && approvedOnPod?.() ? "update" : "changed";
  }
  return pin.version !== want.version ? "version" : "same";
}
