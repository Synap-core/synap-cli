/**
 * The host runner's `verb` executor (hosted verbs, plan b647769e §3.2, plan
 * 64072312 U8): run ONE recipe of a tool installed on this computer, with
 * nobody at the keyboard, for a job the pod queued (`computer.run_recipe`).
 *
 *   approved manifest ─▶ the recipe (`findRecipe`), the OS's pinned programs
 *     ─▶ a fresh folder for this job: in/, out/, scripts/
 *     ─▶ each input file downloaded from the link the lease signed
 *     ─▶ each helper script written ONLY if its sha256 matches
 *     ─▶ `renderRecipe` (the one rule, ported in recipe.ts) ─▶ each step as an
 *        argv (never a shell), with the worker's PATH, in the job's folder;
 *        a READ job's steps each inside the sandbox (confine.ts), or the job
 *        is refused before anything is downloaded or run
 *     ─▶ each `output` param uploaded through the pod (minted for the person
 *        who asked) ─▶ the folder removed, whatever happened.
 *
 * Nothing here decides WHERE it runs or WHETHER it may: the pod chose this
 * computer (the tool is installed and checked here) and the gate decided the
 * run before it was queued. No AI in this path.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { writeSecretFileNoFollow } from "../atomic-file.js";
import { confineArgv, confinedEnv, confineSpecFor, trySandbox, type ConfinementProbe, type ConfineSpec, type ReadConfinement, type Sandbox } from "./confine.js";
import { renderRecipe, findRecipe, type Recipe } from "./recipe.js";
import { fillPlaceholders, redactSecrets, type PlaceholderValues } from "./tool.js";
import { onPath, runProcess, toolsHome } from "./tool-run.js";
import { readSettingsDeclaration } from "./tool-settings.js";
import { HOST_VERB_MAX_FILES, type FinishStep, type HostHub, type HostJobFile, type LeasedHostJob } from "./wire.js";

/**
 * One input file is at most this many bytes (the pod's largest per-type cap:
 * a video, 500 MB): a download past it is stopped and the job fails.
 */
export const RECIPE_INPUT_MAX_BYTES = 500 * 1024 * 1024;

/**
 * The job's folder, given to every step in its environment: an engine that
 * takes a downloaded input (screenlib's `recipe add`) checks the path it was
 * handed is inside THIS job's `in/`, never another file of the computer.
 */
export const JOB_DIR_ENV = "SYNAP_JOB_DIR";

/** One step of a recipe runs at most this long (a 4K export is long; a hang is not). */
export const RECIPE_STEP_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** A failed step's detail keeps the end of what the program said. */
const DETAIL_TAIL = 900;

const MIME: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  m4a: "audio/mp4",
  aac: "audio/aac",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  gif: "image/gif",
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  srt: "application/x-subrip",
  vtt: "text/vtt",
  json: "application/json",
  txt: "text/plain",
};

export function mimeOf(name: string): string {
  return MIME[path.extname(name).slice(1).toLowerCase()] ?? "application/octet-stream";
}

/** A bare file name: what the pod accepted as an output (`outputNameProblem`), checked again here. */
const BARE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

/**
 * A recipe that failed: what the finish says about it, carried on its own
 * fields (the steps so far, the outputs that were sent or not, the read's
 * confinement or `none`). The caller (`runJob`) finishes the job with them.
 */
export class RecipeFailure extends Error {
  constructor(
    message: string,
    readonly steps?: FinishStep[],
    readonly files?: HostJobFile[],
    readonly readConfinement?: ReadConfinement
  ) {
    super(message);
    this.name = "RecipeFailure";
  }
}

export interface RecipeRunDeps {
  hub: Pick<HostHub, "upload">;
  /** The OS and the placeholder values of this computer (`localPlaceholders`). */
  os: string;
  values: PlaceholderValues;
  env: NodeJS.ProcessEnv;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  run?: typeof runProcess;
  /** Stop the running step (a person's Stop, the runner shutting down). */
  signal?: AbortSignal;
  /** Called once everything is ready and before the first step runs (the RUNNING heartbeat). */
  beforeSteps?: () => Promise<void>;
  /** Called between steps: throws when the job must end (lease gone, stop asked). */
  assertGoing?: () => void;
  /** Where jobs' folders go (default `~/.synap/tools/work`). */
  workRoot?: string;
  stepTimeoutMs?: number;
  /** Values never sent in a step's detail (the computer's own key, …). */
  secrets?: string[];
  log?: (line: string) => void;
  /**
   * How this computer confines a read (`probeReadConfinement`). A read job
   * without one, or with `none`, is refused; a write job never reads it.
   */
  confinement?: ConfinementProbe;
}

/**
 * A READ job: the pod marked it (`spec.effect = "read"`, backend#1442), or the
 * recipe AS APPROVED here declares `effect: "read"`. Either one is enough to
 * confine it: confining a read never changes what it may do.
 */
export function isReadJob(job: Pick<LeasedHostJob, "spec" | "installation">): boolean {
  if (job.spec?.effect === "read") return true;
  const found = findRecipe(job.installation.manifest ?? {}, job.spec?.recipe);
  return !("error" in found) && found.effect === "read";
}

export interface RecipeRunResult {
  steps: FinishStep[];
  files: HostJobFile[];
  /** Plain words for the log. */
  message: string;
  /**
   * What the LAST step printed on stdout, the computer's secrets masked. The
   * runner sends it back for a read recipe (`output.stdout`): a read's answer
   * is what it prints (a `library-search` recipe prints its rows).
   */
  stdout: string;
  /** A READ job only: the sandbox each of its steps ran in. */
  readConfinement?: ReadConfinement;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** The OS's pinned programs (`install.<os>.bins`), with this computer's placeholders filled. */
function pinnedBins(manifest: Record<string, unknown>, os: string, values: PlaceholderValues): Record<string, string> {
  const spec = (manifest.spec && typeof manifest.spec === "object" ? manifest.spec : manifest) as Record<string, unknown>;
  const install = (spec.install ?? {}) as Record<string, { bins?: Record<string, string> } | undefined>;
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(install[os]?.bins ?? {})) {
    const f = fillPlaceholders(raw, values);
    if ("error" in f) throw new RecipeFailure(`the pinned ${name}: ${f.error}`);
    out[name] = f.value;
  }
  return out;
}

/**
 * Run the job's recipe. Throws `RecipeFailure` with the steps so far on its
 * `steps` (or whatever `assertGoing` throws, with none); the caller finishes the job.
 */
export async function runRecipe(job: LeasedHostJob, deps: RecipeRunDeps): Promise<RecipeRunResult> {
  const steps: FinishStep[] = [];
  const run = deps.run ?? runProcess;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const say = deps.log ?? (() => {});
  /** A READ job's confinement, said in its finish whatever happens: `none` once it is refused for want of one. */
  let readConfinement: ReadConfinement | undefined;
  const fail = (name: string, detail: string): never => {
    let masked = redactSecrets(detail);
    for (const secret of deps.secrets ?? []) if (secret) masked = masked.split(secret).join("[redacted]");
    steps.push({ name, ok: false, detail: masked.slice(0, 1000) });
    throw new RecipeFailure(detail, steps, undefined, readConfinement);
  };

  const found = findRecipe(job.installation.manifest ?? {}, job.spec.recipe);
  if ("error" in found) return fail("recipe", found.error);
  const recipe: Recipe = found;

  // A read runs inside the sandbox or not at all: refused before anything is downloaded.
  const read = isReadJob(job);
  const sandbox = read ? deps.confinement : undefined;
  if (read && (!sandbox || sandbox.kind === "none")) {
    readConfinement = "none";
    return fail(
      "confine",
      `refused: ${recipe.name} is a read-only recipe, which runs only inside a sandbox, and this computer has none` +
        `${sandbox?.detail ? ` (${sandbox.detail})` : ""}. It was not run.`
    );
  }

  const dir = path.join(deps.workRoot ?? path.join(toolsHome(), "work"), `job-${job.id}`);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const sub of ["in", "out", "scripts", ...(read ? ["tmp"] : [])]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    const values: Record<string, unknown> = { ...job.parameters };

    // The sandbox must START for this very folder, or the job is refused (never run unconfined).
    let confined: { sandbox: Sandbox; spec: ConfineSpec } | undefined;
    if (read && sandbox && sandbox.kind !== "none") {
      const spec = confineSpecFor(fs.realpathSync(dir));
      const t = await trySandbox(sandbox, spec, run, deps.env);
      if (!t.ok) {
        readConfinement = "none";
        fail("confine", `refused: the ${sandbox.kind} sandbox did not hold for this job, so ${recipe.name} was not run: ${t.detail}`);
      }
      confined = { sandbox, spec };
      readConfinement = sandbox.kind;
      say(`read-only: each step runs under ${sandbox.program} (no network, writes only in ${spec.jobDir})`);
    }

    // Inputs: each file param becomes the local copy of the file the lease signed.
    const t0 = Date.now();
    for (const [param, def] of Object.entries(recipe.params)) {
      if (def.type !== "file" && def.type !== "files") continue;
      if (values[param] === undefined) continue;
      const files = job.inputs?.[param] ?? [];
      if (files.length === 0) fail("download inputs", `${param}: the pod sent no link for this file`);
      const local: string[] = [];
      for (const f of files) {
        if (!BARE_NAME.test(f.name)) fail("download inputs", `${param}: ${JSON.stringify(f.name)} is not a bare file name`);
        const to = path.join(dir, "in", f.name);
        if (f.size !== null && f.size > RECIPE_INPUT_MAX_BYTES) fail("download inputs", `${param}: ${f.name} is ${f.size} bytes, over the ${RECIPE_INPUT_MAX_BYTES} a job takes`);
        const res = await fetchImpl(f.url, { signal: deps.signal });
        if (!res.ok || !res.body) fail("download inputs", `${param}: the download answered HTTP ${res.status}`);
        // Counted as it arrives: past the cap it stops; at the end it must be the size the pod said.
        let got = 0;
        const count = new Transform({
          transform(chunk: Buffer, _enc, done) {
            got += chunk.length;
            if (got > RECIPE_INPUT_MAX_BYTES) done(new RecipeFailure(`${param}: ${f.name} is over ${RECIPE_INPUT_MAX_BYTES} bytes: download stopped`));
            else done(null, chunk);
          },
        });
        try {
          await pipeline(Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream), count, fs.createWriteStream(to));
        } catch (err) {
          fail("download inputs", (err as Error).message);
        }
        if (f.size !== null && got !== f.size) fail("download inputs", `${param}: ${f.name} arrived as ${got} bytes, the pod said ${f.size}: incomplete`);
        local.push(to);
      }
      values[param] = def.type === "files" ? local : local[0];
    }
    if (Object.keys(job.inputs ?? {}).length > 0) steps.push({ name: "download inputs", ok: true, durationMs: Date.now() - t0 });

    // Outputs: a bare name, written in this job's out/.
    const outputs: Array<{ param: string; name: string; at: string }> = [];
    for (const [param, def] of Object.entries(recipe.params)) {
      if (def.type !== "output" || values[param] === undefined) continue;
      const name = String(values[param]);
      if (!BARE_NAME.test(name) || name.includes("..")) fail("outputs", `${param}: ${JSON.stringify(name)} is not a bare file name`);
      const at = path.join(dir, "out", name);
      values[param] = at;
      outputs.push({ param, name, at });
    }
    if (outputs.length > HOST_VERB_MAX_FILES) fail("outputs", `the recipe writes ${outputs.length} files; a run returns at most ${HOST_VERB_MAX_FILES}`);

    // Scripts: written only when they are exactly what was approved.
    const scripts: Record<string, string> = {};
    for (const s of recipe.scripts ?? []) {
      if (!/^[a-z0-9][a-z0-9_-]*\.(py|sh)$/.test(s.name)) fail("scripts", `${s.name} is not a script file name`);
      if (sha256(s.source) !== s.sha256) fail("scripts", `${s.name} does not match its pinned sha256: refused`);
      const at = path.join(dir, "scripts", s.name);
      writeSecretFileNoFollow(at, s.source, { mode: 0o600 });
      scripts[s.name] = at;
    }

    let rendered;
    try {
      // `{setting:<key>}` fills from the installation's approved settings (backend#1592).
      rendered = renderRecipe(recipe, values, {
        workdir: dir,
        scripts,
        bins: pinnedBins(job.installation.manifest ?? {}, deps.os, deps.values),
        settings: job.installation.settings ?? {},
        settingsDeclaration: readSettingsDeclaration(job.installation.manifest),
        ...(deps.values.home ? { home: deps.values.home } : {}),
      });
    } catch (err) {
      return fail("fill the recipe", (err as Error).message);
    }

    await deps.beforeSteps?.();
    let lastStdout = "";
    for (const [i, st] of rendered.entries()) {
      deps.assertGoing?.();
      // A recipe says `python`; a Mac ships only `python3`.
      const program = st.program === "python" && !onPath("python", deps.env) ? "python3" : st.program;
      const name = `${i + 1}. ${path.basename(program)}`;
      say(`${name} ${st.args.length} argument(s)`);
      const s0 = Date.now();
      const argv = confined ? confineArgv(confined.sandbox, [program, ...st.args], confined.spec) : [program, ...st.args];
      const stepEnv = { ...deps.env, [JOB_DIR_ENV]: dir };
      const r = await run(argv, {
        env: confined ? confinedEnv(stepEnv, confined.spec) : stepEnv,
        // A confined step and everything it started end together (a timeout, a stop, its own end).
        ...(confined ? { ownGroup: true } : {}),
        cwd: dir,
        timeoutMs: deps.stepTimeoutMs ?? RECIPE_STEP_TIMEOUT_MS,
        signal: deps.signal,
      });
      deps.assertGoing?.();
      if (r.exitCode !== 0) {
        const said = (r.stderr || r.stdout).trim().slice(-DETAIL_TAIL);
        fail(name, `${r.error ?? `exited ${r.exitCode}`}${said ? `: ${said}` : ""}`);
      }
      steps.push({ name, ok: true, durationMs: Date.now() - s0 });
      lastStdout = r.stdout ?? "";
    }

    // Each output goes to the pod, as the work of whoever asked.
    const files: HostJobFile[] = [];
    for (const o of outputs) {
      deps.assertGoing?.();
      // Opened never through a link, and checked on what was opened: only a file the recipe
      // wrote itself goes out, never a link to (or a second name of) a file elsewhere on this computer.
      let fd: number;
      try {
        fd = fs.openSync(o.at, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        files.push({
          param: o.param,
          name: o.name,
          error: code === "ENOENT" ? "the recipe did not write this file" : "not sent: the recipe's output is not a plain file of its own (a link or a second name of another file)",
        });
        continue;
      }
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) {
        fs.closeSync(fd);
        files.push({ param: o.param, name: o.name, error: "not sent: the recipe's output is not a plain file of its own (a link or a second name of another file)" });
        continue;
      }
      const size = st.size;
      if (size === 0) {
        fs.closeSync(fd);
        files.push({ param: o.param, name: o.name, error: "the recipe wrote an empty file" });
        continue;
      }
      let stream: fs.ReadStream | undefined;
      try {
        const ticket = await deps.hub.upload(job, { filename: o.name, mimeType: mimeOf(o.name), size });
        stream = fs.createReadStream("", { fd });
        const put = await fetchImpl(ticket.uploadUrl, {
          method: "PUT",
          headers: { ...ticket.headers, "Content-Length": String(size) },
          body: Readable.toWeb(stream) as unknown as BodyInit,
          // Node's fetch streams a body only half-duplex.
          ...({ duplex: "half" } as Record<string, unknown>),
          signal: deps.signal,
        });
        if (!put.ok) throw new Error(`the upload answered HTTP ${put.status}`);
        files.push({ param: o.param, name: o.name, size, uploadToken: ticket.uploadToken });
      } catch (err) {
        // A lost lease stops everything; any other upload failure is said on the file.
        if ((err as Error).name === "HostLeaseLostError") throw err;
        files.push({ param: o.param, name: o.name, error: `not uploaded: ${(err as Error).message}`.slice(0, 500) });
      } finally {
        // The descriptor is closed whatever happened (a stream closes its own; destroying an ended one is a no-op).
        if (stream) stream.destroy();
        else fs.closeSync(fd);
      }
    }
    const sent = files.filter((f) => f.uploadToken).length;
    steps.push({ name: "upload outputs", ok: sent === outputs.length, ...(sent === outputs.length ? {} : { detail: files.filter((f) => f.error).map((f) => `${f.name}: ${f.error}`).join("; ").slice(0, 1000) }) });
    if (outputs.length > 0 && sent === 0) {
      throw new RecipeFailure("no output reached the pod", steps, files, readConfinement);
    }
    // The computer's own secrets are masked by value. Not the credential-shape
    // masking of a step's detail (`redactSecrets`): it rewrites any
    // `secret: …` it meets, which would corrupt a JSON answer (a sound titled
    // "Secret: …"), and a read recipe prints data, not its environment.
    let stdout = lastStdout;
    for (const secret of deps.secrets ?? []) if (secret) stdout = stdout.split(secret).join("[redacted]");
    return { steps, files, message: `${recipe.name}: ${rendered.length} step(s), ${sent} file(s) returned`, stdout, ...(readConfinement ? { readConfinement } : {}) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
