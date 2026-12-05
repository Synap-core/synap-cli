#!/usr/bin/env node
/**
 * recorder-catalog-bump: point the catalog's `screen-recorder` capability at a
 * new Synap Recorder release (decision 8023c577, D5: a recorder release opens
 * the catalog bump). Run by .github/workflows/recorder.yml after it publishes
 * `recorder-v<VERSION>`; by hand with the same arguments when the workflow
 * cannot push to synap-app (see that workflow's "catalog bump" step).
 *
 *   node scripts/recorder-catalog-bump.mjs --file <screen-recorder.capability.json>
 *     --version 0.2.0 --zip-sha256 <hex> --screenlib-sha256 <hex> --signing adhoc|developer-id
 *     [--team-id 8H6P3KBBGK] [--repo Synap-core/synap-cli]
 *
 * It changes exactly: the darwin download (url, sha256), the linux download
 * (url, sha256), and the darwin check's code requirement (an ad-hoc build is
 * checked by its identifier; a Developer ID build by identifier, Apple's
 * anchor and the team). Anything else in the file is left as it is; a file
 * that does not have those three places is refused (nothing written).
 */

import fs from "node:fs";

export const RECORDER_ID = "live.synap.recorder";
export const DEFAULT_TEAM = "8H6P3KBBGK";
const SHA = /^[a-f0-9]{64}$/;
const VERSION = /^\d+\.\d+\.\d+$/;

/** The `-R=` code requirement the darwin check passes to codesign. */
export function codeRequirement(signing, teamId = DEFAULT_TEAM) {
  if (signing === "adhoc") return `-R=identifier "${RECORDER_ID}"`;
  if (signing === "developer-id") {
    if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new Error(`not an Apple team id: ${teamId}`);
    return `-R=identifier "${RECORDER_ID}" and anchor apple generic and certificate leaf[subject.OU] = "${teamId}"`;
  }
  throw new Error(`signing is adhoc or developer-id, not ${signing}`);
}

/** The manifest with the new release; throws (and changes nothing) when a place it edits is missing. */
export function bumpRecorderCapability(manifest, { version, zipSha256, screenlibSha256, signing, teamId = DEFAULT_TEAM, repo = "Synap-core/synap-cli" }) {
  if (!VERSION.test(version ?? "")) throw new Error(`version is x.y.z, not ${version}`);
  for (const [name, v] of [["zip-sha256", zipSha256], ["screenlib-sha256", screenlibSha256]]) {
    if (!SHA.test(v ?? "")) throw new Error(`${name} is 64 lowercase hex characters`);
  }
  const next = structuredClone(manifest);
  const spec = next?.spec;
  if (spec?.key !== "screen-recorder") throw new Error("this is not the screen-recorder capability");
  const base = `https://github.com/${repo}/releases/download/recorder-v${version}`;
  const download = (os, what) => {
    const steps = spec.install?.[os]?.steps ?? [];
    const found = steps.filter((s) => s.kind === "download" && s.what === what);
    if (found.length !== 1) throw new Error(`install.${os} has ${found.length} ${what} downloads, not one`);
    return found[0];
  };
  const zip = download("darwin", "archive");
  zip.url = `${base}/SynapRecorder.zip`;
  zip.sha256 = zipSha256;
  const lib = download("linux", "binary");
  lib.url = `${base}/screenlib`;
  lib.sha256 = screenlibSha256;
  const command = spec.verify?.darwin?.command;
  const at = Array.isArray(command) ? command.findIndex((a) => typeof a === "string" && a.startsWith("-R=")) : -1;
  if (at < 0 || command[0] !== "/usr/bin/codesign") throw new Error("verify.darwin is not the codesign requirement check");
  command[at] = codeRequirement(signing, teamId);
  return next;
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function main(argv = process.argv.slice(2)) {
  const file = arg(argv, "file");
  if (!file) throw new Error("--file <screen-recorder.capability.json> is required");
  const before = JSON.parse(fs.readFileSync(file, "utf8"));
  const after = bumpRecorderCapability(before, {
    version: arg(argv, "version"),
    zipSha256: arg(argv, "zip-sha256"),
    screenlibSha256: arg(argv, "screenlib-sha256"),
    signing: arg(argv, "signing"),
    ...(arg(argv, "team-id") ? { teamId: arg(argv, "team-id") } : {}),
    ...(arg(argv, "repo") ? { repo: arg(argv, "repo") } : {}),
  });
  fs.writeFileSync(file, JSON.stringify(after, null, 2) + "\n");
  console.log(`${file}: recorder-v${arg(argv, "version")} (${arg(argv, "signing")})`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (err) {
    console.error(`recorder-catalog-bump: ${err.message}`);
    process.exit(1);
  }
}
