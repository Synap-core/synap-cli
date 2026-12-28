/**
 * The host-job wire's single definition is `@synap-core/types/host-jobs`
 * (backend, plan 64072312 U7). Until a types release carries it, the runner
 * mirrors its shapes (src/lib/host/wire.ts); this test pins the mirror to the
 * backend source whenever that source is checked out beside this repo (CI
 * checks out Synap-core/backend as ../synap-backend). It skips, and says so,
 * while backend main does not have the file yet (#779 unmerged).
 * HOST_WIRE_SOURCE=<file> points it at another copy.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildToolCheck, EXCERPT_MAX } from "../src/lib/host/tool.js";
import { readToolState } from "../src/lib/host/tool-setup.js";
import { runComputerFiles } from "../src/lib/host/computer-files.js";
import {
  HOST_BODY_MAX_BYTES,
  HOST_CLEANED_UP_ITEM_MAX,
  HOST_CLEANED_UP_MAX,
  HOST_FINISH_STATUSES,
  HOST_INFRA_REASON_MAX,
  HOST_JOB_KINDS,
  AGENT_ADD_JOB_KIND,
  CLI_UPDATE_JOB_KIND,
  SCRIPT_ONCE_JOB_KIND,
  type AgentAddJobOutput,
  type AgentAddJobSpec,
  type HostJobAgentKeyAnswer,
  HOST_LOG_CAP,
  HOST_STEP_DETAIL_MAX,
  HOST_STEP_NAME_MAX,
  HOST_STEPS_MAX,
  HOST_VERB_MAX_FILES,
  COMPUTER_FILES_CAPABILITY,
  COMPUTER_FILES_RECIPES,
  FOLDER_STATE_ERROR_MAX,
  FOLDER_STATE_PATH_MAX,
  type LeasedLocation,
  TOOL_STATE_REASON_MAX,
  TOOL_STATES,
  type HostJobFile,
  type HostToolState,
  type LeasedHostJob,
} from "../src/lib/host/wire.js";

const source =
  process.env.HOST_WIRE_SOURCE ?? path.resolve(__dirname, "../../synap-backend/packages/types/src/host-jobs/index.ts");
const present = fs.existsSync(source);
if (!present) {
  if (process.env.CI) throw new Error(`host-wire parity: ${source} is absent on CI: the backend checkout is missing`);
  console.warn(`host-wire parity: ${source} is absent: skipped`);
}

const list = (text: string, re: RegExp) => [...(re.exec(text)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);

describe.skipIf(!present)("host-job wire mirror = @synap-core/types/host-jobs", () => {
  const text = present ? fs.readFileSync(source, "utf8") : "";
  it("job kinds (as a set: the order is the backend's); agent_add (backend#1764) and cli_update (plan d8d386c6) once the backend has them", () => {
    const kinds = list(text, /HOST_JOB_WIRE_KINDS = \[([^\]]+)\]/);
    expect(kinds.length).toBeGreaterThan(0);
    const ours = [...HOST_JOB_KINDS, ...[AGENT_ADD_JOB_KIND, CLI_UPDATE_JOB_KIND, SCRIPT_ONCE_JOB_KIND].filter((k) => kinds.includes(k))];
    expect([...kinds].sort()).toEqual(ours.sort());
  });

  // backend#1764: agent_add's spec, its key answer and its finish output.
  const agentAdd = /interface AgentAddJobSpec/.test(text);
  if (present && !agentAdd) console.warn("host-wire parity: the backend's host-jobs has no agent_add yet (backend#1764): those cases skipped");
  it.skipIf(!agentAdd)("agent_add: every field the runner reads or sends is one the pod's types declare", () => {
    const block = (name: string) => new RegExp(`interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(text)?.[1] ?? "";
    const fields = (body: string) => [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]).sort();
    const spec: Required<AgentAddJobSpec> = { op: "agent_add", templateSlug: "", agentType: "", agentUserId: "", role: null, seat: null };
    const answer: Required<HostJobAgentKeyAnswer> = {
      agentUserId: "", agentType: "", templateSlug: "", role: null, seat: null, displayName: "", apiKey: "", keyId: "", expiresAt: null,
    };
    const output: Required<AgentAddJobOutput> = { detect: { found: true }, login: { ok: true }, mcpConfigPath: "" };
    expect(fields(block("AgentAddJobSpec"))).toEqual(Object.keys(spec).sort());
    expect(fields(block("HostJobAgentKeyAnswer"))).toEqual(Object.keys(answer).sort());
    expect(fields(block("AgentAddJobOutput"))).toEqual(Object.keys(output).sort());
    expect(text).toMatch(/jobKinds: z\.array\(/);
    expect(text).toMatch(/HostJobAgentKeyBodySchema = z\.object\(\{ leaseId: LeaseId \}\)/);
  });
  it("finish verdicts", () => {
    expect(list(text, /status: z\.enum\(\[([^\]]+)\]\)/)).toEqual([...HOST_FINISH_STATUSES]);
  });
  it("log cap and body cap", () => {
    expect(text).toMatch(/HOST_LOG_CAP = 64 \* 1024;/);
    expect(HOST_LOG_CAP).toBe(64 * 1024);
    expect(text).toMatch(/HOST_BODY_MAX_BYTES = 2 \* 1024 \* 1024;/);
    expect(HOST_BODY_MAX_BYTES).toBe(2 * 1024 * 1024);
  });
  it("every field of the tool check the runner sends is one the pod's schema reads (derived from a real check)", () => {
    const check = buildToolCheck({
      toolVersion: "1.0",
      os: "darwin",
      arch: "arm64",
      ok: true,
      run: { exitCode: 0, stdout: "v1.0", stderr: "" },
      smoke: { ok: true, run: { exitCode: 0, stdout: "ok", stderr: "" } },
    });
    const keys = [...Object.keys(check), ...Object.keys(check.verify!), ...Object.keys(check.verify!.smoke!)];
    expect(keys.length).toBeGreaterThanOrEqual(10);
    for (const k of new Set(keys)) expect(text, `the pod's host-jobs schema has no "${k}"`).toMatch(new RegExp(`\\b${k}\\??:`));
    expect(text).toMatch(new RegExp(`excerpt: z\\.string\\(\\)\\.max\\(${EXCERPT_MAX}\\)|EXCERPT_MAX = ${EXCERPT_MAX}|max\\(${EXCERPT_MAX}\\)`));
  });

  it("a check whose program did not start (not installed, timed out) has no exit code: the pod accepts null", () => {
    // The runner sends exitCode null then (runProcess); a schema that wants a number refuses the finish with 400.
    expect(buildToolCheck({ toolVersion: null, os: "darwin", arch: "arm64", ok: false, run: { exitCode: null, stdout: "", stderr: "", error: "x is not installed" } }).verify!.exitCode).toBeNull();
    const verify = /HostVerifySchema = z\.object\(\{([\s\S]*?)\n\}\);/.exec(text)?.[1] ?? "";
    expect(verify, "HostVerifySchema not found").not.toBe("");
    for (const m of verify.matchAll(/exitCode: (z\.[^\n,]+)/g)) expect(m[1], "exitCode must be nullable").toMatch(/\.nullable\(\)|\.nullish\(\)/);
  });

  it("heartbeat phases and the 127.0.0.1-only port report", () => {
    expect(text).toMatch(/phase: z\.enum\(\["setup", "running"\]\)/);
    expect(text).toMatch(/host: z\.literal\("127\.0\.0\.1"\)/);
  });
  it("the finish's limits are the pod's (a finish past one is refused whole: job 7b8b69a3)", () => {
    const finish = /HostJobFinishBodySchema = z\s*\.object\(\{([\s\S]*?)\n {2}\}\)/.exec(text)?.[1] ?? "";
    expect(finish, "HostJobFinishBodySchema not found").not.toBe("");
    expect(finish).toMatch(new RegExp(`infraReason: z\\.string\\(\\)\\.max\\(${HOST_INFRA_REASON_MAX}\\)`));
    expect(finish).toMatch(new RegExp(`name: z\\.string\\(\\)\\.min\\(1\\)\\.max\\(${HOST_STEP_NAME_MAX}\\)`));
    expect(finish).toMatch(new RegExp(`detail: z\\.string\\(\\)\\.max\\(${HOST_STEP_DETAIL_MAX}\\)`));
    expect(finish).toMatch(new RegExp(`\\)\\s*\\.max\\(${HOST_STEPS_MAX}\\)\\s*\\.optional\\(\\),\\s*log:`));
    expect(finish).toMatch(new RegExp(`cleanedUp: z\\.array\\(z\\.string\\(\\)\\.max\\(${HOST_CLEANED_UP_ITEM_MAX}\\)\\)\\.max\\(${HOST_CLEANED_UP_MAX}\\)`));
  });

  it("a hosted verb's files: every field the runner sends is one the pod's schema reads, and the cap is the pod's", () => {
    const schema = /HostJobFileSchema = z\.object\(\{([\s\S]*?)\n\}\);/.exec(text)?.[1] ?? "";
    expect(schema, "HostJobFileSchema not found").not.toBe("");
    const sent: Required<HostJobFile> = { param: "out", name: "a.mp4", size: 1, uploadToken: "t", error: "e" };
    for (const k of Object.keys(sent)) expect(schema, `HostJobFileSchema has no "${k}"`).toMatch(new RegExp(`\\b${k}:`));
    expect(text).toMatch(new RegExp(`HOST_VERB_MAX_FILES = ${HOST_VERB_MAX_FILES};`));
    const upload = /HostJobUploadBodySchema = z\.object\(\{([\s\S]*?)\n\}\);/.exec(text)?.[1] ?? "";
    for (const k of ["leaseId", "filename", "mimeType", "size"]) expect(upload, `upload body has no "${k}"`).toMatch(new RegExp(`\\b${k}:`));
  });

  // backend#1592: a tool's settings on the lease, its own state on a report and a finish.
  const tool1592 = /HostToolStateSchema/.test(text);
  if (present && !tool1592) {
    if (process.env.CI) throw new Error("host-wire parity: the backend's host-jobs has no toolState / settings on CI (backend#1592 is on main)");
    console.warn("host-wire parity: the backend's host-jobs has no toolState / settings: those cases skipped");
  }

  it.skipIf(!tool1592)("every toolState the runner sends passes the pod's REAL HostToolStateSchema (zod), whatever the tool wrote", async () => {
    const { HostToolStateSchema } = (await import(source)) as { HostToolStateSchema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synap-state-zod-"));
    const file = path.join(dir, "state.json");
    const written: Array<Record<string, unknown>> = [
      { state: "stopped", reason: "only 2.8 GB free", since: "2026-12-05T03:00:00+0200" },
      { state: "running", since: "2026-02-30T10:00:00Z" },
      { state: "running", since: "2026-12-05T24:00:00Z" },
      { state: "paused", since: "2026-12-05T10:00Z" },
      { state: "paused", since: "2026-12-05T10:00:00.123456789-05:30" },
      { state: "stopped", since: "2026-12-05T10:00:00" },
      { state: "stopped", reason: `  ${"y".repeat(400)}  `, since: 12 },
      { state: "running", reason: "token=abc Bearer xyz.123" },
      { state: "running", reason: "   " },
    ];
    let withSince = 0;
    for (const body of written) {
      fs.writeFileSync(file, JSON.stringify(body));
      const sent = readToolState(file).state;
      expect(sent, JSON.stringify(body)).toBeDefined();
      const parsed = HostToolStateSchema.safeParse(sent);
      expect(parsed.success, `${JSON.stringify(body)} -> ${JSON.stringify(sent)}: ${JSON.stringify(parsed.error)}`).toBe(true);
      if (sent!.since) withSince += 1;
    }
    expect(withSince).toBeGreaterThanOrEqual(3);
    // Non-vacuity: the schema does refuse a since the runner never sends (no offset). Whether it refuses `+0200`
    // depends on the zod the pod resolves (3.25 accepts it, 4 wants +HH:MM): the runner sends only toISOString().
    expect(HostToolStateSchema.safeParse({ state: "running", since: "2026-12-05T03:00:00" }).success).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!tool1592)("a tool's state: the states, the reason cap, an ISO since with an offset, sent on report AND finish", () => {
    expect(list(text, /TOOL_STATES = \[([^\]]+)\]/)).toEqual([...TOOL_STATES]);
    expect(text).toMatch(new RegExp(`TOOL_STATE_REASON_MAX = ${TOOL_STATE_REASON_MAX};`));
    const schema = /HostToolStateSchema = z\s*\.object\(\{([\s\S]*?)\n {2}\}\)/.exec(text)?.[1] ?? "";
    expect(schema, "HostToolStateSchema not found").not.toBe("");
    const sent: Required<HostToolState> = { state: "stopped", reason: "r", since: "2026-12-05T01:00:00Z" };
    for (const k of Object.keys(sent)) expect(schema, `HostToolStateSchema has no "${k}"`).toMatch(new RegExp(`\\b${k}:`));
    expect(schema).toMatch(/since: z\.string\(\)\.max\(64\)\.datetime\(\{ offset: true \}\)/);
    // ObservedFields is spread into both the report and the finish body.
    const observed = /const ObservedFields = \{([\s\S]*?)\n\};/.exec(text)?.[1] ?? "";
    expect(observed).toMatch(/toolState: HostToolStateSchema\.optional\(\)/);
    for (const body of ["HostJobReportBodySchema", "HostJobFinishBodySchema"])
      expect(text, `${body} does not spread ObservedFields`).toMatch(new RegExp(`${body} = z\\s*\\.object\\(\\{\\s*leaseId[\\s\\S]*?\\.\\.\\.ObservedFields`));
  });

  it.skipIf(!tool1592)("the lease's installation carries settings and settingsVersion, the shapes the runner reads", () => {
    const leased = /export interface LeasedHostJob \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    expect(leased, "LeasedHostJob not found").not.toBe("");
    expect(leased).toMatch(/settings: Record<string, unknown>;/);
    expect(leased).toMatch(/settingsVersion: number \| null;/);
    const inst: Pick<LeasedHostJob["installation"], "settings" | "settingsVersion"> = { settings: {}, settingsVersion: null };
    expect(Object.keys(inst)).toEqual(["settings", "settingsVersion"]);
  });

  // backend#1680: a lease's locations, and the built-in computer-files capability the runner answers natively.
  const computerFilesSource = path.resolve(path.dirname(source), "../capability-manifest/computer-files.ts");
  const loc1680 = /LeasedLocation/.test(text) && fs.existsSync(computerFilesSource);
  if (present && !loc1680) console.warn("host-wire parity: the backend has no locations / computer-files yet (backend#1680): those cases skipped");

  it.skipIf(!loc1680)("the lease's installation carries locations, each one the fields the runner writes to locations.json", () => {
    const leased = /export interface LeasedHostJob \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    expect(leased).toMatch(/locations\?: Record<string, LeasedLocation>;/);
    const decl = /export interface LeasedLocation \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    expect(decl, "LeasedLocation not found").not.toBe("");
    const theirs = [...decl.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]).sort();
    const mine: Required<LeasedLocation> = { computerId: "c", computerName: null, path: "/p", location: null, libraryId: null };
    expect(theirs).toEqual(Object.keys(mine).sort());
    expect(decl).toMatch(/computerName: string \| null;/);
    expect(decl).toMatch(/libraryId: string \| null;/);
  });

  it.skipIf(!loc1680)("computer-files: the capability and recipe names, and every answer the runner prints passes the pod's REAL FolderStateSchema", async () => {
    const cf = (await import(computerFilesSource)) as {
      COMPUTER_FILES_CAPABILITY: string;
      COMPUTER_FILES_RECIPES: readonly string[];
      FolderStateSchema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } };
      readFolderState: (o: unknown) => { ok: boolean };
    };
    expect(cf.COMPUTER_FILES_CAPABILITY).toBe(COMPUTER_FILES_CAPABILITY);
    expect([...cf.COMPUTER_FILES_RECIPES]).toEqual([...COMPUTER_FILES_RECIPES]);
    const src = fs.readFileSync(computerFilesSource, "utf8");
    expect(src).toMatch(new RegExp(`path: z\\.string\\(\\)\\.min\\(1\\)\\.max\\(${FOLDER_STATE_PATH_MAX}\\)`));
    expect(src).toMatch(new RegExp(`error: z\\.string\\(\\)\\.max\\(${FOLDER_STATE_ERROR_MAX}\\)`));
    const home = fs.mkdtempSync(path.join(__dirname, ".computer-files-parity-"));
    try {
      const file = path.join(home, "a-file");
      fs.writeFileSync(file, "x");
      const cases: Array<[string, string, string]> = [
        ["folder-ensure", path.join(home, "made", "here"), "linux"],
        ["folder-ensure", path.join(home, "made", "here"), "linux"],
        ["folder-check", path.join(home, "not-yet"), "linux"],
        ["folder-check", path.join(home, "made"), "linux"],
        ["folder-ensure", "/etc/nope", "linux"],
        ["folder-ensure", file, "linux"],
        ["folder-ensure", "/mnt/gone-disk-xyz/clips", "linux"],
        // A long path in the error: cut to the pod's limit (never created: the system's own folder).
        ["folder-ensure", `/etc/${"y".repeat(1000)}`, "linux"],
        ["folder-check", "/Volumes/T7", "darwin"],
      ];
      let withError = 0;
      for (const [recipe, p, sys] of cases) {
        const installation = {
          capabilityKey: "screen-recorder",
          manifest: { settings: { fields: [{ key: "storage", type: "folder" }, { key: "storeOn", type: "location", engine: { setting: "storage" } }] } },
          settings: { storage: p },
        } as unknown as LeasedHostJob["installation"];
        const { answer } = runComputerFiles({ spec: { builtin: "computer-files", recipe, capabilityKey: "screen-recorder" }, parameters: { path: p }, installation }, { home, os: sys });
        // As the pod reads it: the finish's output.stdout, a JSON string.
        const parsed = cf.FolderStateSchema.safeParse(JSON.parse(JSON.stringify(answer)));
        expect(parsed.success, `${recipe} ${p.slice(0, 60)} -> ${JSON.stringify(answer).slice(0, 300)}: ${JSON.stringify(parsed.error)}`).toBe(true);
        expect(cf.readFolderState(JSON.stringify(answer)).ok).toBe(true);
        if (answer.error) withError += 1;
      }
      expect(withError).toBeGreaterThanOrEqual(4);
      // Non-vacuity: the schema does refuse a shape the runner never sends.
      expect(cf.FolderStateSchema.safeParse({ path: "/x", exists: true, writable: true, freeBytes: 1.5, totalBytes: null }).success).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

