/**
 * `synap waker status`: is each agent's program found where the service looks.
 * The rule on real files and folders; then the real CLI in a child process,
 * against a fake pod on loopback, with a throwaway HOME.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { agentPrograms } from "../src/lib/agent-programs.js";
import { buildWakerServiceSpec, renderWakerUnit, unitEnvironment, wakerSearchPath, wakerUnitPath } from "../src/commands/waker.js";
import { plistPathFor, renderPlist } from "../src/commands/worker-service.js";

const ROOT = path.join(__dirname, "..");
let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "synap-programs-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function program(dir: string, name: string, mode = 0o755): string {
  fs.mkdirSync(path.join(tmp, dir), { recursive: true });
  const file = path.join(tmp, dir, name);
  fs.writeFileSync(file, "#!/bin/sh\n", { mode });
  return file;
}

const TEMPLATES = [
  { slug: "claude-code", name: "Claude Code", harness: "claude-code", aliases: [], detect: { bins: ["claude"], homePaths: [".claude"] }, wake: { program: "claude" } },
  { slug: "hermes", name: "Hermes Agent", harness: "hermes", aliases: ["hermes-agent"], detect: null, wake: { program: "hermes" } },
  { slug: "tool", name: "Tool", harness: "tool", aliases: [], detect: { bins: ["tool-a", "tool-b"] }, wake: null },
  { slug: "cursor", name: "Cursor", harness: "cursor", aliases: [], detect: { bins: [], homePaths: [".cursor"] }, wake: null },
  { slug: "odd", name: "Odd", harness: "odd", aliases: [], detect: null, wake: { program: "../x" } },
];
const one = (type: string | null, searchPath: string) => agentPrograms([{ name: "a", type }], TEMPLATES, searchPath)[0]!;

describe("agentPrograms", () => {
  it("finds the program the template starts, on the given path only", () => {
    const at = program("bin", "claude");
    expect(one("claude-code", path.join(tmp, "bin"))).toMatchObject({ template: "claude-code", program: "claude", found: true, path: at });
    expect(one("claude-code", path.join(tmp, "empty"))).toMatchObject({ program: "claude", found: false, path: null });
  });

  it("a file that cannot run is not the program", () => {
    program("noexec", "claude", 0o644);
    expect(one("claude-code", path.join(tmp, "noexec")).found).toBe(false);
  });

  it("knows a type by the template's other names", () => {
    program("bin", "hermes");
    expect(one("hermes-agent", path.join(tmp, "bin"))).toMatchObject({ template: "hermes", found: true });
  });

  it("with nothing to start it, looks for what tells it is installed", () => {
    const at = program("bin", "tool-b");
    expect(one("tool", path.join(tmp, "bin"))).toMatchObject({ program: "tool-b", found: true, path: at });
  });

  it("cannot tell is null, never not found", () => {
    const dir = path.join(tmp, "bin");
    expect(one("cursor", dir)).toMatchObject({ template: "cursor", program: null, found: null });
    expect(one("unknown", dir)).toMatchObject({ template: null, found: null });
    expect(one(null, dir)).toMatchObject({ template: null, found: null });
  });

  it("a template names a program, never a path to follow", () => {
    program("bin", "x");
    program("bin/sub", "y");
    expect(one("odd", path.join(tmp, "bin", "sub"))).toMatchObject({ program: null, found: null });
  });
});

describe("wakerSearchPath: where the service looks, not this terminal", () => {
  const spec = (home: string, searchPath: string) => buildWakerServiceSpec({}, { home, nodePath: "/opt/n/bin/node", synapPath: "/opt/n/bin/synap", searchPath });

  it("reads the PATH in the installed Mac service", async () => {
    const home = path.join(tmp, "mac");
    const s = spec(home, "/Users/a b/&bin");
    fs.mkdirSync(path.dirname(plistPathFor(home, s.label)), { recursive: true });
    fs.writeFileSync(plistPathFor(home, s.label), renderPlist(s));
    expect(await wakerSearchPath(home, "darwin", { PATH: "/only/here" })).toBe(s.environment.PATH);
  });

  it("reads the PATH in the installed Linux service, quoted or not", async () => {
    for (const dir of ["/plain/bin", "/with space/100%/bin"]) {
      const home = path.join(tmp, `linux-${dir.length}`);
      const s = spec(home, dir);
      fs.mkdirSync(path.dirname(wakerUnitPath(home)), { recursive: true });
      fs.writeFileSync(wakerUnitPath(home), renderWakerUnit(s));
      expect(await wakerSearchPath(home, "linux", { PATH: "/only/here" })).toBe(s.environment.PATH);
    }
    expect(unitEnvironment("[Service]\nEnvironment=HOME=/h\n", "PATH")).toBeUndefined();
  });

  it("with no service here, what an install from this terminal would give it", async () => {
    const dirs = (await wakerSearchPath(path.join(tmp, "none"), "darwin", { PATH: "/my/nvm/bin" })).split(":");
    expect(dirs).toContain("/my/nvm/bin");
    expect(dirs).toContain(path.join(tmp, "none", ".local", "bin"));
  });
});

describe("synap waker status --json", () => {
  let server: http.Server;
  let podUrl: string;
  let templates: { status: number; body: unknown };
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const say = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url?.startsWith("/api/hub/agent-templates")) return say(templates.status, templates.body);
      if (req.url?.includes("/wake")) return say(200, { computer: { id: "c1", name: "testmac" }, wakesAgents: true, agents: [] });
      say(404, { error: `unexpected ${req.url}` });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    podUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  function status(): Promise<{ stdout: string; stderr: string }> {
    const home = path.join(tmp, "home");
    program("home/.local/bin", "claude");
    fs.mkdirSync(path.join(home, ".synap"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".synap", "config.json"),
      JSON.stringify({
        activePod: "default",
        pods: { default: { podUrl, workspaceId: "", agentUserId: "c1", hubApiKey: "FAKE-COMPUTER", credential: "computer", savedAt: "" } },
        agentKeys: { "claude-code": { hubApiKey: "FAKE-1", agentUserId: "a1", podUrl } },
        agents: {
          reviewer: { podName: "default", apiKey: "FAKE-2", createdAt: "", agentUserId: "a2", agentType: "hermes", podUrl },
          elsewhere: { podName: "other", apiKey: "FAKE-3", createdAt: "", agentUserId: "a3", agentType: "claude-code", podUrl: "https://other.example" },
        },
      })
    );
    return new Promise((resolve) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SYNAP_")));
      const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "src/index.ts"), "waker", "status", "--json"], {
        cwd: ROOT,
        env: { ...env, HOME: home, USERPROFILE: home, NO_COLOR: "1", PATH: "/usr/bin:/bin" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", () => resolve({ stdout, stderr }));
    });
  }

  it("says it for each agent of this pod, and no key", async () => {
    templates = { status: 200, body: { templates: TEMPLATES } };
    const r = await status();
    const out = JSON.parse(r.stdout);
    expect(out.pod).toMatchObject({ computer: "testmac" });
    expect(out.programs.map((p: { agent: string; found: boolean }) => [p.agent, p.found])).toEqual([
      ["reviewer", false],
      ["claude-code", true],
    ]);
    expect(r.stdout + r.stderr).not.toContain("FAKE-");
  }, 60_000);

  it("a list that could not be read is an error, never an empty list", async () => {
    templates = { status: 503, body: { code: "TEMPLATES_UNAVAILABLE", error: "Try again." } };
    const out = JSON.parse((await status()).stdout);
    expect(out.pod).toMatchObject({ computer: "testmac" });
    expect(out.programs.error).toContain("503");
  }, 60_000);
});
