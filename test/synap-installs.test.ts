/**
 * One synap install (dogfood 13 Dec 2026): `command -v synap` was an nvm
 * install of 1.13.1 while the waker's service ran Homebrew's 1.13.2. The
 * install names both and the command that removes the other; doctor warns
 * when the service and the terminal differ; update updates the one the
 * service runs. Real files: two npm prefixes, each `bin/synap` a link into
 * `lib/node_modules/@synap-core/cli`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findSynapInstalls, installPrefix, installsNotice, describeInstall, removeInstallCommand, synapOnPath } from "../src/lib/synap-installs.js";
import { synapInstallCheck } from "../src/commands/doctor.js";
import { runUpdate } from "../src/commands/update.js";
import { buildWakerServiceSpec, installWakerAfterInit, WAKER_LABEL, type WakeList } from "../src/commands/waker.js";
import { plistPathFor, renderPlist, type ServiceDeps } from "../src/commands/worker-service.js";

/** An npm prefix holding synap `version`: `<prefix>/bin/synap` -> `<prefix>/lib/node_modules/@synap-core/cli/dist/index.js`. */
function prefix(root: string, name: string, version: string): { prefix: string; bin: string } {
  const p = path.join(root, name);
  const pkg = path.join(p, "lib", "node_modules", "@synap-core", "cli");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@synap-core/cli", version }));
  fs.writeFileSync(path.join(pkg, "dist", "index.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  fs.mkdirSync(path.join(p, "bin"), { recursive: true });
  fs.symlinkSync(path.join(pkg, "dist", "index.js"), path.join(p, "bin", "synap"));
  return { prefix: fs.realpathSync(p), bin: path.join(p, "bin", "synap") };
}

function twoInstalls() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "synap-installs-"));
  const nvm = prefix(root, "nvm", "1.13.1");
  const brew = prefix(root, "brew", "1.13.2");
  return { root, nvm, brew, searchPath: `${path.dirname(nvm.bin)}${path.delimiter}${path.dirname(brew.bin)}` };
}

describe("synap installs: one per npm prefix", () => {
  it("reads the prefix and version through the bin link; a second path to one install is one install", () => {
    const t = twoInstalls();
    expect(installPrefix("/opt/homebrew/lib/node_modules/@synap-core/cli/dist/index.js")).toBe("/opt/homebrew");
    expect(installPrefix("/Users/a/code/synap-cli/src/index.ts")).toBeNull();
    const all = findSynapInstalls(t.searchPath, [t.brew.bin, path.join(t.brew.prefix, "lib", "node_modules", "@synap-core", "cli", "dist", "index.js")]);
    expect(all.map((i) => [i.prefix, i.version])).toEqual([
      [t.nvm.prefix, "1.13.1"],
      [t.brew.prefix, "1.13.2"],
    ]);
    expect(synapOnPath(t.searchPath)?.prefix).toBe(t.nvm.prefix);
    expect(removeInstallCommand(all[0]!)).toBe(`npm uninstall -g --prefix ${t.nvm.prefix} @synap-core/cli`);
  });

  it("a relative PATH entry is never read (it names another folder in every working directory)", () => {
    const t = twoInstalls();
    const rel = path.relative(process.cwd(), path.dirname(t.nvm.bin));
    expect(path.isAbsolute(rel)).toBe(false);
    const p = `${rel}${path.delimiter}${path.dirname(t.brew.bin)}`;
    expect(synapOnPath(p)?.prefix).toBe(t.brew.prefix);
    expect(findSynapInstalls(p).map((i) => i.prefix)).toEqual([t.brew.prefix]);
  });

  it("not an npm global install (pnpm, volta, a dev checkout): never `rm` or `npm --prefix`, but the way it was installed", () => {
    for (const entry of [
      "/Users/a/Library/pnpm/global/5/node_modules/@synap-core/cli/dist/index.js",
      "/Users/a/.volta/tools/image/packages/@synap-core/cli/lib/node_modules/@synap-core/cli/dist/index.js",
      "/Users/a/code/synap-cli/dist/index.js",
    ]) {
      expect(installPrefix(entry)).toBeNull();
      const cmd = removeInstallCommand({ path: "/Users/a/bin/synap", entry, prefix: installPrefix(entry), version: null });
      expect(cmd).toBe("the way it was installed (/Users/a/bin/synap is not an npm global install)");
      expect(cmd).not.toMatch(/^rm |--prefix/);
    }
  });

  it("the notice: which one the service runs, which one the terminal runs, and the command that removes the other; none for one install", () => {
    const t = twoInstalls();
    const n = installsNotice(describeInstall(t.brew.bin), findSynapInstalls(t.searchPath, [t.brew.bin]), synapOnPath(t.searchPath));
    expect(n).toBe(
      [
        `This computer has 2 synap installs. The waker's service runs ${t.brew.bin} (1.13.2), the one you ran.`,
        `\`synap\` in your terminal runs another one: ${t.nvm.bin} (1.13.1).`,
        "Keep the one the waker's service runs; remove the other:",
        `  npm uninstall -g --prefix ${t.nvm.prefix} @synap-core/cli`,
      ].join("\n")
    );
    expect(installsNotice(describeInstall(t.brew.bin), findSynapInstalls(path.dirname(t.brew.bin), [t.brew.bin]), null)).toBeNull();
  });
});

describe("waker install names the installs (the founder's Mac)", () => {
  it("installed from Homebrew's synap while nvm's comes first on PATH: both named, the remove command said", async () => {
    const t = twoInstalls();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "installs-mac-"));
    const service: ServiceDeps = {
      home,
      uid: 501,
      platform: "darwin",
      sleep: async () => {},
      launchctl: async (args) => (args[0] === "print" ? { code: 113, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" }),
    };
    const lines: string[] = [];
    const wake: WakeList = { computer: { id: "m", name: "Mac" }, wakesAgents: true, leaseMs: 120_000, agents: [], unreadable: [] };
    expect(
      await installWakerAfterInit({
        service,
        synapPath: t.brew.bin,
        nodePath: "/opt/homebrew/bin/node",
        searchPath: t.searchPath,
        computer: async () => ({ podUrl: "https://pod.test", computerKey: "k" }),
        fetchImpl: (async () => new Response(JSON.stringify(wake))) as unknown as typeof fetch,
        say: (l) => lines.push(l),
      })
    ).toBe("installed");
    const said = lines.join("\n");
    expect(said).toContain(`The waker's service runs ${t.brew.bin} (1.13.2), the one you ran.`);
    expect(said).toContain(`npm uninstall -g --prefix ${t.nvm.prefix} @synap-core/cli`);
  });
});

describe("doctor: the service runs the synap the terminal runs", () => {
  it("they differ: a failure naming both; the fix keeps the service's install (one rule everywhere) and removes the terminal's", () => {
    const t = twoInstalls();
    const c = synapInstallCheck({
      serviceSynap: t.brew.bin,
      service: describeInstall(t.brew.bin),
      terminal: synapOnPath(t.searchPath),
      installs: findSynapInstalls(t.searchPath, [t.brew.bin]),
    });
    expect(c.ok).toBe(false);
    expect(c.detail).toBe(`\`synap\` in your terminal runs ${t.nvm.bin} (1.13.1), but the waker's service runs ${t.brew.bin} (1.13.2)`);
    expect(c.fix).toBe(`Keep the one the waker's service runs; remove the other: npm uninstall -g --prefix ${t.nvm.prefix} @synap-core/cli`);
  });

  it("one install the service and the terminal share: a pass; a service entry that is gone: a failure", () => {
    const t = twoInstalls();
    const only = path.dirname(t.brew.bin);
    expect(synapInstallCheck({ serviceSynap: t.brew.bin, service: describeInstall(t.brew.bin), terminal: synapOnPath(only), installs: findSynapInstalls(only, [t.brew.bin]) }).ok).toBe(true);
    const gone = path.join(t.root, "gone", "bin", "synap");
    const c = synapInstallCheck({ serviceSynap: gone, service: describeInstall(gone), terminal: synapOnPath(only), installs: findSynapInstalls(only) });
    expect(c).toMatchObject({ ok: false });
    expect(c.detail).toContain("is not there any more");
  });
});

describe("synap update updates the synap the waker's service runs", () => {
  it("run from nvm's synap while the service runs Homebrew's: npm installs under Homebrew's prefix, says so, and names the other install", async () => {
    const t = twoInstalls();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "installs-update-"));
    fs.mkdirSync(path.dirname(plistPathFor(home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(
      plistPathFor(home, WAKER_LABEL),
      renderPlist(buildWakerServiceSpec({}, { home, nodePath: "/opt/homebrew/bin/node", synapPath: t.brew.bin }))
    );
    const order: string[] = [];
    const said: string[] = [];
    const tagsUnder: Array<string | null | undefined> = [];
    const code = await runUpdate({
      synapPath: t.nvm.bin,
      service: {
        home,
        uid: 501,
        platform: "darwin",
        launchctl: async (args) => (args[0] === "print" ? { code: 0, stdout: "state = running\n", stderr: "" } : { code: 0, stdout: "", stderr: "" }),
      },
      npm: async (args) => (order.push(`npm ${args.join(" ")}`), 0),
      // npm's dist-tags are read under the prefix of the install updated, as the install itself is.
      distTags: async (under) => (tagsUnder.push(under), { latest: "1.14.0" }),
      refreshWaker: async (args, under) => (order.push(`new synap under ${under}: ${args.join(" ")}`), 0),
      say: (l) => said.push(l),
      warn: (l) => said.push(`warn: ${l}`),
    });
    expect(code).toBe(0);
    expect(tagsUnder).toEqual([t.brew.prefix]);
    expect(order).toEqual([`npm install -g --prefix ${t.brew.prefix} @synap-core/cli@1.14.0`, `new synap under ${t.brew.prefix}: waker install`]);
    expect(said.join("\n")).toContain(`Updating the synap the waker's service runs, ${t.brew.bin} (1.13.2)`);
    expect(said.join("\n")).toContain(
      `warn: This synap, ${t.nvm.bin} (1.13.1), is another install than the one the waker's service runs; it is not updated. Keep the one the waker's service runs and remove this one: npm uninstall -g --prefix ${t.nvm.prefix} @synap-core/cli`
    );
  });

  it("the service's synap has no readable version: nothing installed, never this process's own version in its place", async () => {
    const t = twoInstalls();
    fs.writeFileSync(path.join(t.brew.prefix, "lib", "node_modules", "@synap-core", "cli", "package.json"), "{not json");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "installs-update-"));
    fs.mkdirSync(path.dirname(plistPathFor(home, WAKER_LABEL)), { recursive: true });
    fs.writeFileSync(
      plistPathFor(home, WAKER_LABEL),
      renderPlist(buildWakerServiceSpec({}, { home, nodePath: "/opt/homebrew/bin/node", synapPath: t.brew.bin }))
    );
    const order: string[] = [];
    const said: string[] = [];
    const code = await runUpdate({
      synapPath: t.nvm.bin,
      // This process (nvm's) has a version; it is not the one updated.
      ownVersion: "1.13.1",
      service: { home, uid: 501, platform: "darwin", launchctl: async () => ({ code: 0, stdout: "", stderr: "" }) },
      npm: async (args) => (order.push(`npm ${args.join(" ")}`), 0),
      distTags: async () => ({ latest: "1.14.0" }),
      refreshWaker: async () => 0,
      installedVersion: async () => null,
      say: (l) => said.push(l),
      warn: (l) => said.push(`warn: ${l}`),
    });
    expect(code).toBe(1);
    expect(order).toEqual([]);
    expect(said).toContain("warn: Nothing was updated: cannot tell which version is here: run `synap update --channel latest`.");
  });
});
