/**
 * A tool's login item (backend#1592's contract, `loginItemSchema`): the
 * LaunchAgent plist and the systemd user unit as exact text (golden, with
 * every escaping case), the Synap marker that alone lets the runner replace
 * or remove a file, and the launchctl / systemctl calls through the exec
 * seam: never sudo, never a system-wide location.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  carriesMarker,
  installLoginItem,
  loginItemDisabled,
  loginItemLoaded,
  loginItemTarget,
  NotSynapsFileError,
  planLoginItem,
  removeLoginItem,
  renderPlist,
  renderUnit,
  systemdQuote,
  xmlEscape,
  type LoginItemPlan,
  type LoginItemTarget,
} from "../src/lib/host/login-item.js";
import type { ProcessResult } from "../src/lib/host/tool.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "synap-login-item-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const target = (os: "darwin" | "linux", key = "screen-recorder"): LoginItemTarget => {
  const t = loginItemTarget(key, os, home);
  if ("error" in t) throw new Error(t.error);
  return t;
};

/** Every character the two formats must escape, in one argument. */
const NASTY = `a&b<c>d"e'f%g$h\\i j;k`;

const plan = (os: "darwin" | "linux", over: Partial<LoginItemPlan> = {}): LoginItemPlan => ({
  ...target(os),
  argv: ["/Users/p/.synap/tools/opt/recorder/SynapRecorder.app/Contents/MacOS/SynapRecorder", "--spool", "/Volumes/Rec & Co/clips", "--mode", NASTY],
  restart: "on-failure",
  ...over,
});

describe("the login item's name and place", () => {
  it("is live.synap.tool.<capabilityKey>, in the person's own LaunchAgents or systemd user folder", () => {
    expect(target("darwin")).toEqual({
      capabilityKey: "screen-recorder",
      name: "live.synap.tool.screen-recorder",
      os: "darwin",
      file: path.join(home, "Library", "LaunchAgents", "live.synap.tool.screen-recorder.plist"),
    });
    expect(target("linux").file).toBe(path.join(home, ".config", "systemd", "user", "live.synap.tool.screen-recorder.service"));
  });
  it("refuses a key that makes no valid label, and Windows", () => {
    expect(loginItemTarget("Bad Key", "darwin", home)).toEqual({ error: expect.stringContaining("cannot name a login item") });
    expect(loginItemTarget("x", "win32", home)).toEqual({ error: expect.stringContaining("win32") });
  });
});

describe("the plist (golden)", () => {
  it("ProgramArguments is an array of XML-escaped strings, never a shell line; the marker and KeepAlive per restart", () => {
    expect(renderPlist(plan("darwin", { logFile: "/Users/p/.synap/tools/logs/screen-recorder.login-item.log" }))).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        "  <key>Label</key>",
        "  <string>live.synap.tool.screen-recorder</string>",
        "  <key>SynapManaged</key>",
        "  <true/>",
        "  <key>SynapCapability</key>",
        "  <string>screen-recorder</string>",
        "  <key>ProgramArguments</key>",
        "  <array>",
        "    <string>/Users/p/.synap/tools/opt/recorder/SynapRecorder.app/Contents/MacOS/SynapRecorder</string>",
        "    <string>--spool</string>",
        "    <string>/Volumes/Rec &amp; Co/clips</string>",
        "    <string>--mode</string>",
        "    <string>a&amp;b&lt;c&gt;d&quot;e&apos;f%g$h\\i j;k</string>",
        "  </array>",
        "  <key>RunAtLoad</key>",
        "  <true/>",
        "  <key>KeepAlive</key>",
        "  <dict>",
        "    <key>SuccessfulExit</key>",
        "    <false/>",
        "  </dict>",
        "  <key>StandardOutPath</key>",
        "  <string>/Users/p/.synap/tools/logs/screen-recorder.login-item.log</string>",
        "  <key>StandardErrorPath</key>",
        "  <string>/Users/p/.synap/tools/logs/screen-recorder.login-item.log</string>",
        "</dict>",
        "</plist>",
        "",
      ].join("\n")
    );
    expect(renderPlist(plan("darwin"))).not.toMatch(/\/bin\/sh|-c<\/string>/);
  });
  it("restart always keeps it alive; never does not", () => {
    expect(renderPlist(plan("darwin", { restart: "always" }))).toContain("  <key>KeepAlive</key>\n  <true/>\n");
    expect(renderPlist(plan("darwin", { restart: "never" }))).toContain("  <key>KeepAlive</key>\n  <false/>\n");
  });
  it("xmlEscape escapes the five XML characters, & first", () => {
    expect(xmlEscape(`&amp;<>"'`)).toBe("&amp;amp;&lt;&gt;&quot;&apos;");
  });
});

describe("the systemd unit (golden)", () => {
  it("ExecStart quotes each argv item, escapes \\ and \", doubles % and $; the marker line; Restart per restart", () => {
    expect(renderUnit(plan("linux", { argv: ["/home/p/.synap/tools/opt/rec/bin/rec", "--spool", "/media/p/Rec & Co/clips", NASTY], restart: "always" }))).toBe(
      [
        "# synap-managed: screen-recorder",
        "# Written by Synap (synap worker): replaced or removed only by Synap.",
        "[Unit]",
        "Description=Synap tool screen-recorder",
        "",
        "[Service]",
        "Type=simple",
        `ExecStart="/home/p/.synap/tools/opt/rec/bin/rec" "--spool" "/media/p/Rec & Co/clips" "a&b<c>d\\"e'f%%g$$h\\\\i j;k"`,
        "Restart=always",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n")
    );
  });
  it("restart never is Restart=no; on-failure is on-failure", () => {
    expect(renderUnit(plan("linux", { restart: "never" }))).toContain("\nRestart=no\n");
    expect(renderUnit(plan("linux"))).toContain("\nRestart=on-failure\n");
  });
  it("systemdQuote: a specifier and a variable cannot expand", () => {
    expect(systemdQuote("%h/$HOME")).toBe('"%%h/$$HOME"');
    expect(systemdQuote('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
});

describe("planLoginItem: the pinned program and the filled args", () => {
  const decl = { fields: [{ key: "storage", type: "folder", required: true }, { key: "mode", type: "choice", default: "all" }] };
  const fill = (values: Record<string, unknown>) => ({
    placeholders: { home: "/Users/p", tools: "/Users/p/.synap/tools/opt", brewPrefix: "/opt/homebrew", models: "/m", workdir: "/w", fixture: "/f" },
    settings: { declaration: decl, values },
  });
  const item = { program: "recorder", args: ["--spool", "{setting:storage}", "--mode", "{setting:mode}", "--settings", "{tools}/screen-recorder/settings.json"] };
  const bins = { recorder: "{tools}/recorder/SynapRecorder.app/Contents/MacOS/SynapRecorder" };

  it("argv = the pinned bin, then each arg filled once (~ expanded, defaults applied)", () => {
    const p = planLoginItem({ target: target("darwin"), item, bins, fill: fill({ storage: "~/Movies/Synap" }) });
    expect(p.argv).toEqual([
      "/Users/p/.synap/tools/opt/recorder/SynapRecorder.app/Contents/MacOS/SynapRecorder",
      "--spool",
      "/Users/p/Movies/Synap",
      "--mode",
      "all",
      "--settings",
      "/Users/p/.synap/tools/opt/screen-recorder/settings.json",
    ]);
    expect(p.restart).toBe("on-failure");
  });
  it("a value that holds a placeholder is never filled again", () => {
    const p = planLoginItem({ target: target("darwin"), item, bins, fill: fill({ storage: "/x/{tools}" }) });
    expect(p.argv[2]).toBe("/x/{tools}");
  });
  it("refuses a control character, a leading -, a program not pinned, {workdir} and {fixture}", () => {
    expect(() => planLoginItem({ target: target("darwin"), item, bins, fill: fill({ storage: "/x\nExecStartPre=/bin/evil" }) })).toThrow(/control character/);
    expect(() => planLoginItem({ target: target("darwin"), item, bins, fill: fill({ storage: "/x", mode: "--evil" }) })).toThrow(/starts with "-"/);
    expect(() => planLoginItem({ target: target("darwin"), item: { program: "ffmpeg" }, bins, fill: fill({ storage: "/x" }) })).toThrow(/not one of install\.darwin\.bins/);
    for (const ph of ["{workdir}", "{fixture}"]) {
      expect(() => planLoginItem({ target: target("darwin"), item: { program: "recorder", args: [ph] }, bins, fill: fill({ storage: "/x" }) })).toThrow(/no value for/);
    }
  });
  it("re-checks EVERY final argv item for a control character: a literal arg and the bin path too", () => {
    expect(() => planLoginItem({ target: target("darwin"), item: { program: "recorder", args: ["--a\tb"] }, bins, fill: fill({ storage: "/x" }) })).toThrow(
      /argument 1 holds a control character/
    );
    expect(() => planLoginItem({ target: target("darwin"), item: { program: "recorder" }, bins: { recorder: "/opt/rec\n/bin" }, fill: fill({ storage: "/x" }) })).toThrow(
      /argument 0 holds a control character/
    );
  });
});

describe("escaping: & $ \\ in both formats", () => {
  it("the plist escapes & and leaves $ and \\ as they are (XML has no meaning for them)", () => {
    expect(renderPlist(plan("darwin", { argv: ["/b", "a&b", "$HOME", "c\\d"] }))).toContain(
      "    <string>a&amp;b</string>\n    <string>$HOME</string>\n    <string>c\\d</string>\n"
    );
  });
  it("the unit leaves & as it is, doubles $, escapes \\", () => {
    expect(renderUnit(plan("linux", { argv: ["/b", "a&b", "$HOME", "c\\d"] }))).toContain('ExecStart="/b" "a&b" "$$HOME" "c\\\\d"\n');
  });
});


const L = "/bin/launchctl";
const S = "/usr/bin/systemctl";

/** A fake launchctl / systemctl: records every argv and its time limit, keeps what is loaded. */
function fakeSystem(opts: { loaded?: boolean; disabled?: boolean; fail?: string; race?: boolean; stuck?: boolean } = {}) {
  const calls: string[][] = [];
  const limits: Array<number | undefined> = [];
  let loaded = opts.loaded ?? false;
  const ok = (stdout = ""): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
  const run = async (argv: string[], o?: { timeoutMs?: number }): Promise<ProcessResult> => {
    calls.push(argv);
    limits.push(o?.timeoutMs);
    if (opts.fail && argv.join(" ").includes(opts.fail)) return { exitCode: 1, stdout: "", stderr: "Failed to connect to bus: No medium found" };
    const verb = argv[0] === L ? argv[1] : argv[2];
    switch (verb) {
      case "print":
        return loaded ? ok("state = running\n") : { exitCode: 113, stdout: "", stderr: "Could not find service" };
      case "print-disabled":
        return ok(`disabled services = {\n\t"com.apple.x" => enabled\n\t"live.synap.tool.screen-recorder" => ${opts.disabled ? "disabled" : "enabled"}\n}\n`);
      case "bootout":
        // The race: the program exited between our look and the bootout.
        if (opts.race || !loaded) {
          loaded = false;
          return { exitCode: 3, stdout: "", stderr: "Boot-out failed: 3: No such process" };
        }
        if (!opts.stuck) loaded = false;
        return ok();
      case "bootstrap":
        loaded = true;
        return ok();
      case "is-enabled":
        return opts.disabled ? { exitCode: 1, stdout: "disabled\n", stderr: "" } : loaded ? ok("enabled\n") : { exitCode: 1, stdout: "disabled\n", stderr: "" };
      case "is-active":
        return loaded ? ok("active\n") : { exitCode: 3, stdout: "inactive\n", stderr: "" };
      case "enable":
        loaded = true;
        return ok();
      case "disable":
      case "stop":
        loaded = false;
        return ok();
      default:
        return ok();
    }
  };
  const sleeps: number[] = [];
  return { calls, limits, sleeps, run, deps: { run, uid: 501, systemctl: S, sleep: async (ms: number) => void sleeps.push(ms) } };
}

const label = "gui/501/live.synap.tool.screen-recorder";
const unit = "live.synap.tool.screen-recorder.service";

describe("install, update and remove through the exec seam", () => {
  it("macOS install: the plist is written, then bootstrapped in gui/<uid>, by absolute path", async () => {
    const sys = fakeSystem();
    const p = plan("darwin");
    const a = await installLoginItem(p, sys.deps);
    expect(fs.readFileSync(p.file, "utf8")).toBe(renderPlist(p));
    expect(fs.statSync(p.file).mode & 0o777).toBe(0o644);
    expect(sys.calls).toEqual([
      [L, "print-disabled", "gui/501"],
      [L, "print", label],
      [L, "bootstrap", "gui/501", p.file],
    ]);
    expect(a).toMatchObject({ disabled: false, step: { name: expect.stringMatching(/loaded$/) } });
  });
  it("macOS update: bootout first, waits until it is gone, then bootstrap", async () => {
    const sys = fakeSystem();
    const p = plan("darwin");
    await installLoginItem(p, sys.deps);
    sys.calls.length = 0;
    await installLoginItem({ ...p, argv: [...p.argv, "--new"] }, sys.deps);
    expect(sys.calls).toEqual([
      [L, "print-disabled", "gui/501"],
      [L, "print", label],
      [L, "bootout", label],
      [L, "print", label],
      [L, "bootstrap", "gui/501", p.file],
    ]);
    expect(fs.readFileSync(p.file, "utf8")).toContain("<string>--new</string>");
  });
  it("macOS update: a program that exits between the look and the bootout is not an error", async () => {
    const sys = fakeSystem({ loaded: true, race: true });
    const p = plan("darwin");
    await installLoginItem(p, sys.deps);
    expect(sys.calls.map((c) => c[1])).toEqual(["print-disabled", "print", "bootout", "bootstrap"]);
  });
  it("macOS update: a program that never lets go fails after the wait (~25 s), never bootstraps a second copy", async () => {
    const sys = fakeSystem({ loaded: true, stuck: true });
    await expect(installLoginItem(plan("darwin"), sys.deps)).rejects.toThrow(/still loaded 25 s after launchctl bootout/);
    expect(sys.sleeps.reduce((a, b) => a + b, 0)).toBe(25_000);
    expect(sys.calls.some((c) => c[1] === "bootstrap")).toBe(false);
  });
  it("macOS remove: bootout, then the file goes; with the file already gone, the label is still booted out", async () => {
    const sys = fakeSystem();
    const p = plan("darwin");
    await installLoginItem(p, sys.deps);
    sys.calls.length = 0;
    expect(await removeLoginItem(p, sys.deps)).toMatchObject({ ok: true, name: expect.stringMatching(/stopped, removed$/) });
    expect(sys.calls).toEqual([
      [L, "bootout", label],
      [L, "print", label],
    ]);
    expect(fs.existsSync(p.file)).toBe(false);
    // Gone from disk but still loaded (a program launchd keeps from a deleted plist): booted out by its label.
    const still = fakeSystem({ loaded: true });
    expect(await removeLoginItem(p, still.deps)).toMatchObject({ ok: true, name: expect.stringMatching(/: stopped$/) });
    expect(still.calls[0]).toEqual([L, "bootout", label]);
    // Nothing loaded, nothing there: not an error.
    expect(await removeLoginItem(p, fakeSystem().deps)).toMatchObject({ ok: true, name: expect.stringMatching(/not loaded$/) });
  });
  it("Linux install: daemon-reload, enable --now; update: daemon-reload, enable, restart; remove: disable --now, daemon-reload", async () => {
    const sys = fakeSystem();
    const p = plan("linux");
    await installLoginItem(p, sys.deps);
    expect(fs.readFileSync(p.file, "utf8")).toBe(renderUnit(p));
    await installLoginItem(p, sys.deps);
    await removeLoginItem(p, sys.deps);
    expect(sys.calls).toEqual([
      [S, "--user", "daemon-reload"],
      [S, "--user", "enable", "--now", unit],
      [S, "--user", "is-enabled", unit],
      [S, "--user", "daemon-reload"],
      [S, "--user", "enable", unit],
      [S, "--user", "restart", unit],
      [S, "--user", "disable", "--now", unit],
      [S, "--user", "daemon-reload"],
    ]);
    expect(fs.existsSync(p.file)).toBe(false);
  });
  it("Linux remove with the unit file already gone: the unit is stopped, then daemon-reload", async () => {
    const sys = fakeSystem({ loaded: true });
    await removeLoginItem(plan("linux"), sys.deps);
    expect(sys.calls).toEqual([
      [S, "--user", "stop", unit],
      [S, "--user", "daemon-reload"],
    ]);
  });
  it("every call has a time limit; never sudo, never a system-wide place", async () => {
    for (const os of ["darwin", "linux"] as const) {
      const sys = fakeSystem();
      const p = plan(os);
      await installLoginItem(p, sys.deps);
      await installLoginItem(p, sys.deps);
      await loginItemLoaded(p, sys.deps);
      await removeLoginItem(p, sys.deps);
      expect(sys.limits.length).toBe(sys.calls.length);
      for (const l of sys.limits) expect(l).toBe(30_000);
      for (const c of sys.calls) {
        expect(c[0]).toBe(os === "darwin" ? L : S);
        expect(c.join(" ")).not.toMatch(/\bsudo\b|\/Library\/LaunchDaemons|\/etc\/systemd|--system/);
        if (c[0] === S) expect(c[1]).toBe("--user");
        if (c[0] === L) expect(c.join(" ")).toContain("gui/501");
      }
      expect(p.file.startsWith(home)).toBe(true);
    }
  });
  it("Linux with no user bus: the failure says how to fix it", async () => {
    const sys = fakeSystem({ fail: "daemon-reload" });
    await expect(installLoginItem(plan("linux"), sys.deps)).rejects.toThrow(/no user session bus.*enable-linger/);
  });
});

describe("a login item the person turned off is never turned back on", () => {
  it("macOS: listed disabled by print-disabled: the plist is written, never bootstrapped", async () => {
    const sys = fakeSystem({ disabled: true });
    const p = plan("darwin");
    const a = await installLoginItem(p, sys.deps);
    expect(a.disabled).toBe(true);
    expect(fs.existsSync(p.file)).toBe(true);
    expect(sys.calls.some((c) => c[1] === "bootstrap")).toBe(false);
    expect(await loginItemDisabled(p, sys.deps)).toBe(true);
    expect(await loginItemDisabled(p, fakeSystem().deps)).toBe(false);
  });
  it("Linux: a unit Synap wrote that is-enabled says disabled: rewritten, daemon-reload, never enabled or restarted", async () => {
    const p = plan("linux");
    await installLoginItem(p, fakeSystem().deps);
    const sys = fakeSystem({ disabled: true });
    const a = await installLoginItem(p, sys.deps);
    expect(a.disabled).toBe(true);
    expect(sys.calls).toEqual([
      [S, "--user", "is-enabled", unit],
      [S, "--user", "daemon-reload"],
    ]);
  });
});

describe("the Synap marker: a file Synap did not write is never replaced or removed", () => {
  for (const os of ["darwin", "linux"] as const) {
    it(`${os}: a file without the marker is refused, left byte for byte, and nothing is run`, async () => {
      const sys = fakeSystem();
      const p = plan(os);
      fs.mkdirSync(path.dirname(p.file), { recursive: true });
      const theirs = os === "darwin" ? "<plist><dict><key>Label</key><string>live.synap.tool.screen-recorder</string></dict></plist>" : "[Service]\nExecStart=/usr/bin/theirs\n";
      fs.writeFileSync(p.file, theirs);
      await expect(installLoginItem(p, sys.deps)).rejects.toBeInstanceOf(NotSynapsFileError);
      await expect(removeLoginItem(p, sys.deps)).rejects.toBeInstanceOf(NotSynapsFileError);
      expect(fs.readFileSync(p.file, "utf8")).toBe(theirs);
      expect(sys.calls).toEqual([]);
    });
  }
  it("a link planted at the path is refused (never followed), for install and remove", async () => {
    const sys = fakeSystem();
    const p = plan("darwin");
    fs.mkdirSync(path.dirname(p.file), { recursive: true });
    const elsewhere = path.join(home, "elsewhere.plist");
    fs.writeFileSync(elsewhere, renderPlist(p));
    fs.symlinkSync(elsewhere, p.file);
    await expect(installLoginItem(p, sys.deps)).rejects.toBeInstanceOf(NotSynapsFileError);
    await expect(removeLoginItem(p, sys.deps)).rejects.toBeInstanceOf(NotSynapsFileError);
    expect(fs.lstatSync(p.file).isSymbolicLink()).toBe(true);
    expect(sys.calls).toEqual([]);
  });
  it("the marker names the capability: another capability's marker does not count, in either format", () => {
    const t = target("linux");
    expect(carriesMarker("# synap-managed: screen-recorder\n[Service]\n", t)).toBe(true);
    expect(carriesMarker("# synap-managed: other\n[Service]\n", t)).toBe(false);
    expect(carriesMarker("[Service]\n# not synap-managed: screen-recorder\n", t)).toBe(false);
    expect(carriesMarker(renderPlist(plan("darwin")), target("darwin"))).toBe(true);
    expect(carriesMarker(renderPlist({ ...plan("darwin"), capabilityKey: "other" }), target("darwin"))).toBe(false);
    expect(carriesMarker("<key>SynapManaged</key>\n<true/>", target("darwin"))).toBe(false);
    expect(carriesMarker("<key>SynapManaged</key>\n<false/><key>SynapCapability</key><string>screen-recorder</string>", target("darwin"))).toBe(false);
  });
});

describe("loginItemLoaded", () => {
  it("macOS: launchctl print answers 0 = loaded (with its state); 113 = not loaded", async () => {
    const t = target("darwin");
    expect(await loginItemLoaded(t, fakeSystem({ loaded: true }).deps)).toEqual({ loaded: true, detail: "loaded in gui/501 (running)" });
    expect(await loginItemLoaded(t, fakeSystem().deps)).toEqual({ loaded: false, detail: "not loaded in gui/501" });
  });
  it("Linux: is-enabled = loaded; is-active is said", async () => {
    const t = target("linux");
    expect(await loginItemLoaded(t, fakeSystem({ loaded: true }).deps)).toEqual({ loaded: true, detail: "enabled, active" });
    expect((await loginItemLoaded(t, fakeSystem().deps)).loaded).toBe(false);
  });
});
