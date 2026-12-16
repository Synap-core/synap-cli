/** `renderWakeArgs`: the `{prompt}` and `{cwd}` placeholders, and the pin that hashes the template, not the render. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentWakeSpec } from "../lib/agent-template.js";
import { checkEnginePin, engineFor, pinFor, renderWakeArgs, wakeHash, type WorkerEngine } from "./worker-engine.js";

const wake = (args: string[]): AgentWakeSpec => ({ program: "codex", args, params: {}, envStrip: [] });
const CODEX = ["exec", "--skip-git-repo-check", "-s", "workspace-write", "--add-dir", "{cwd}", "{prompt}"];

describe("renderWakeArgs {cwd}", () => {
  it("fills {cwd} with the worker's folder, beside {prompt}", () => {
    expect(renderWakeArgs(wake(CODEX), { prompt: "do it", cwd: "/work/repos" })).toEqual([
      "exec", "--skip-git-repo-check", "-s", "workspace-write", "--add-dir", "/work/repos", "do it",
    ]);
  });
  it("fills {cwd} inside a larger arg", () => {
    expect(renderWakeArgs(wake(["--dir={cwd}/x", "{prompt}"]), { prompt: "p", cwd: "/w" })).toEqual(["--dir=/w/x", "p"]);
  });
  it("still throws on a placeholder nothing gives", () => {
    expect(() => renderWakeArgs(wake(["{nope}"]), { prompt: "p", cwd: "/w" })).toThrow(/needs \{nope\}/);
  });
  it("throws when the run gives no cwd (never a literal {cwd})", () => {
    expect(() => renderWakeArgs(wake(CODEX), { prompt: "p" })).toThrow(/needs \{cwd\}/);
  });
});

describe("the engine pin and {cwd}", () => {
  const engine = (args: string[]): WorkerEngine => ({
    kind: "program", template: "codex", program: "codex", programPath: "/bin/codex", version: "1", wake: wake(args),
  } as unknown as WorkerEngine);
  it("hashes the template argv: the same template is one pin whatever the folder", () => {
    expect(pinFor(engine(CODEX)).args).toEqual(CODEX);
    expect(wakeHash(pinFor(engine(CODEX)))).toBe(wakeHash(pinFor(engine(CODEX))));
  });
  it("a template that adds {cwd} is a different pin (re-pin as official, #165)", () => {
    expect(wakeHash(pinFor(engine(CODEX)))).not.toBe(wakeHash(pinFor(engine(["exec", "{prompt}"]))));
  });
});

describe("a wake this CLI cannot fill is refused when the engine is resolved", () => {
  const tpl = (args: string[], params: AgentWakeSpec["params"] = {}) => ({ slug: "codex", harness: "codex", wake: { program: "sh", args, params, envStrip: [] } });
  it("an unknown placeholder is refused once, at start, naming the template", () => {
    expect(() => engineFor("a", "codex", tpl(["{prompt}", "{nope}"]), "/bin:/usr/bin")).toThrow(/"codex".*cannot fill.*\{nope\}/);
  });
  it("a required param this CLI never gives is refused", () => {
    expect(() => engineFor("a", "codex", tpl(["{prompt}"], { extra: { required: true } }), "/bin:/usr/bin")).toThrow(/param "extra"/);
  });
  it("{prompt} and {cwd} (declared required) resolve", () => {
    const e = engineFor("a", "codex", tpl(["--add-dir", "{cwd}", "{prompt}"], { cwd: { type: "path", required: true } }), "/bin:/usr/bin");
    expect(e.kind).toBe("program");
  });
});

describe("a refused pin shows {cwd} as the real folder, in the message only", () => {
  it("the message names the folder; the hash stays on the template", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pin-home-"));
    const eng = (args: string[]) =>
      ({ kind: "program", template: "codex", program: "codex", programPath: "/bin/codex", version: "1", wake: wake(args) }) as unknown as WorkerEngine;
    checkEnginePin(home, "a", eng(["exec", "{prompt}"]), {});
    let err: unknown;
    try {
      checkEnginePin(home, "a", eng(CODEX), { cwd: "/work/repos" });
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toContain("--add-dir /work/repos");
    expect((err as Error).message).not.toContain("{cwd}");
    expect((err as Error).message).toContain(wakeHash(pinFor(eng(CODEX))));
  });
});
