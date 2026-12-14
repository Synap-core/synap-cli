/**
 * `synap update` (founder decision 6d3306dd): installs the newest synap
 * globally, then restarts this computer's waker service on it, and says what
 * happens when none is installed. `runUpdate` with a fake npm and a fake
 * launchctl / systemctl; one run of the real CLI from source, which must
 * install nothing.
 */

import { describe, it, expect } from "vitest";
import { spawnSync } from "child_process";
import fs from "node:fs";
import os from "node:os";
import path from "path";
import { CLI_PACKAGE, runUpdate } from "../src/commands/update.js";
import { buildWakerServiceSpec, renderWakerUnit, WAKER_LABEL, WAKER_UNIT, wakerUnitPath } from "../src/commands/waker.js";
import { plistPathFor, renderPlist, type ServiceDeps } from "../src/commands/worker-service.js";

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "src/index.ts");
const GLOBAL_SYNAP = "/usr/local/lib/node_modules/@synap-core/cli/dist/index.js";

const WORKER = "live.synap.worker-reviewer";
/** npm's latest in these tests; the synap updated is this one (its path is not there), so its own version, older, is the version here. */
const LATEST = "1.14.0";
const CLI_LATEST = `${CLI_PACKAGE}@${LATEST}`;

function mac(o: { installed?: boolean; running?: boolean; worker?: boolean } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "update-mac-"));
  const plist = (label: string) => {
    fs.mkdirSync(path.dirname(plistPathFor(home, label)), { recursive: true });
    fs.writeFileSync(plistPathFor(home, label), `<plist><dict><key>Label</key><string>${label}</string></dict></plist>`);
  };
  if (o.installed) plist(WAKER_LABEL);
  if (o.worker) plist(WORKER);
  const calls: string[] = [];
  const service: ServiceDeps = {
    home,
    uid: 501,
    platform: "darwin",
    launchctl: async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "print") return o.running ? { code: 0, stdout: "state = running\n", stderr: "" } : { code: 113, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { service, calls };
}

function update(
  service: ServiceDeps,
  over: { synapPath?: string; npmExit?: number | null; refreshExit?: number | null; run?: Parameters<typeof runUpdate>[0]["run"] } = {}
) {
  const order: string[] = [];
  const said: string[] = [];
  const done = runUpdate({
    synapPath: over.synapPath ?? GLOBAL_SYNAP,
    service,
    npm: async (args) => (order.push(`npm ${args.join(" ")}`), over.npmExit === undefined ? 0 : over.npmExit),
    distTags: async () => ({ latest: LATEST }),
    // This synap is the one updated (no install says its version here): its own, older version.
    ownVersion: "1.0.0",
    refreshWaker: async (args) => (order.push(`new synap: ${args.join(" ")}`), over.refreshExit === undefined ? 0 : over.refreshExit),
    ...(over.run ? { run: over.run } : {}),
    say: (l) => said.push(l),
    warn: (l) => said.push(`warn: ${l}`),
  });
  return { done, order, said };
}

describe("synap update", () => {
  it("installs the newest synap globally, has the NEW synap rewrite the waker's service, then kickstarts it", async () => {
    const m = mac({ installed: true, running: true });
    const u = update(m.service);
    expect(await u.done).toBe(0);
    expect(u.order).toEqual([`npm install -g ${CLI_LATEST}`, "new synap: waker install"]);
    expect(m.calls).toContain(`kickstart -k gui/501/${WAKER_LABEL}`);
    expect(u.said.join("\n")).toContain(`The waker restarted on the new version (the login service ${WAKER_LABEL})`);
  });

  it("the new synap cannot rewrite the service: said, and the waker is still restarted", async () => {
    const m = mac({ installed: true, running: true });
    const u = update(m.service, { refreshExit: null });
    expect(await u.done).toBe(0);
    expect(m.calls).toContain(`kickstart -k gui/501/${WAKER_LABEL}`);
    expect(u.said.join("\n")).toContain("could not rewrite the waker's service (it was not found)");
  });

  it("per-agent worker services are restarted on the new version too", async () => {
    const m = mac({ worker: true, running: true });
    const u = update(m.service);
    expect(await u.done).toBe(0);
    expect(m.calls).toContain(`kickstart -k gui/501/${WORKER}`);
    expect(u.said.join("\n")).toContain(`Restarted on the new version: ${WORKER}.`);
  });

  it("no waker service on this computer: updated, nothing restarted, and the one command to have one", async () => {
    const m = mac();
    const u = update(m.service);
    expect(await u.done).toBe(0);
    expect(m.calls.some((c) => c.startsWith("kickstart"))).toBe(false);
    expect(u.order).toEqual([`npm install -g ${CLI_LATEST}`]);
    expect(u.said.join("\n")).toContain("No waker service runs on this computer, so nothing was restarted.");
    expect(u.said.join("\n")).toContain("synap waker install");
  });

  it("Linux: systemctl --user restart of the waker's unit", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "update-linux-"));
    fs.mkdirSync(path.dirname(wakerUnitPath(home)), { recursive: true });
    fs.writeFileSync(wakerUnitPath(home), "[Unit]\n");
    const calls: string[] = [];
    const run = async (cmd: "systemctl" | "loginctl", args: string[]) => (calls.push(`${cmd} ${args.join(" ")}`), { code: 0, stdout: "", stderr: "" });
    const u = update({ home, uid: 1000, platform: "linux", launchctl: async () => ({ code: 1, stdout: "", stderr: "" }) }, { run });
    expect(await u.done).toBe(0);
    expect(u.order).toEqual([`npm install -g ${CLI_LATEST}`, "new synap: waker install"]);
    expect(calls).toEqual([`systemctl --user restart ${WAKER_UNIT}`]);
  });

  it("the new synap rewrites the service with the --protocols it was installed with (4f2aecf8), on a Mac and on Linux", async () => {
    const ctx = (home: string) => ({ home, nodePath: "/usr/local/bin/node", synapPath: GLOBAL_SYNAP, searchPath: "/usr/bin" });
    const m = mac({ running: true });
    fs.mkdirSync(path.dirname(plistPathFor(m.service.home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(plistPathFor(m.service.home, WAKER_LABEL), renderPlist(buildWakerServiceSpec({ protocols: "work-folder" }, ctx(m.service.home))));
    const u = update(m.service);
    expect(await u.done).toBe(0);
    expect(u.order).toEqual([`npm install -g ${CLI_LATEST}`, "new synap: waker install --protocols work-folder"]);

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "update-linux-protocols-"));
    fs.mkdirSync(path.dirname(wakerUnitPath(home)), { recursive: true });
    fs.writeFileSync(wakerUnitPath(home), renderWakerUnit(buildWakerServiceSpec({ protocols: "code,work-folder" }, ctx(home))));
    const run = async () => ({ code: 0, stdout: "", stderr: "" });
    const l = update({ home, uid: 1000, platform: "linux", launchctl: async () => ({ code: 1, stdout: "", stderr: "" }) }, { run });
    expect(await l.done).toBe(0);
    expect(l.order).toEqual([`npm install -g ${CLI_LATEST}`, "new synap: waker install --protocols code,work-folder"]);
  });

  it("an installed service whose --protocols is not one: said, and rewritten without them (never a service that stops at every start)", async () => {
    const m = mac({ running: true });
    fs.mkdirSync(path.dirname(plistPathFor(m.service.home, WAKER_LABEL)), { recursive: true });
    const ctx = { home: m.service.home, nodePath: "/usr/local/bin/node", synapPath: GLOBAL_SYNAP, searchPath: "/usr/bin" };
    fs.writeFileSync(plistPathFor(m.service.home, WAKER_LABEL), renderPlist(buildWakerServiceSpec({ protocols: "cod" }, ctx)));
    const u = update(m.service);
    expect(await u.done).toBe(0);
    expect(u.order).toEqual([`npm install -g ${CLI_LATEST}`, "new synap: waker install"]);
    expect(u.said.join("\n")).toMatch(/warn: The waker's options could not be read from its service file \(live\.synap\.waker\.plist: --protocols takes/);
  });

  it("npm fails: nothing is restarted, exit 1", async () => {
    const m = mac({ installed: true, running: true });
    const u = update(m.service, { npmExit: 243 });
    expect(await u.done).toBe(1);
    expect(m.calls).toEqual([]);
    expect(u.said.join("\n")).toContain("failed (exit 243): nothing was restarted");
  });

  it("from npx's cache: nothing installed, the one global install said instead", async () => {
    const m = mac({ installed: true, running: true });
    const u = update(m.service, { synapPath: "/Users/a/.npm/_npx/0123/node_modules/@synap-core/cli/dist/index.js" });
    expect(await u.done).toBe(1);
    expect(u.order).toEqual([]);
    expect(m.calls).toEqual([]);
    expect(u.said.join("\n")).toContain("Install it first (npm install -g @synap-core/cli)");
  });

  it("the real CLI from source installs nothing and says why", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", CLI, "update"], {
      cwd: ROOT,
      encoding: "utf-8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    const out = r.stdout + r.stderr;
    expect(r.status).toBe(1);
    expect(out).toContain("Nothing was updated. This synap runs from source");
    expect(out).toContain("npm install -g @synap-core/cli");
  }, 30_000);
});
