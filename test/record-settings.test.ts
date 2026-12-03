/**
 * `synap record` settings (~/.synap/recorder.json): the defaults the founder
 * chose (mode all, the library on the devbox, 2 min away / 10 min clips,
 * microphone off), every problem named at once, and the edits the commands
 * make (config set, apps add/remove) validated before they are written.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_APPS,
  REMOTE_PATH_RE,
  addApp,
  defaultSettings,
  ensureSettings,
  loadSettings,
  parseSettings,
  recorderPaths,
  removeApp,
  saveSettings,
  setSetting,
} from "../src/lib/recorder/settings.js";

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "rec-settings-"));

describe("recorder settings", () => {
  it("an empty file records nothing and assumes no machine: the founder's choices are defaults, the apps and the library are his to set", () => {
    const s = defaultSettings();
    expect(s.mode).toBe("all");
    expect(s.apps).toEqual([]);
    expect(s.segment).toEqual({ awaySeconds: 120, maxMinutes: 10 });
    expect(s.video).toEqual({ fps: 30, maxHeight: 1080, codec: "h264" });
    expect(s.audio.mic).toBe(false);
    expect(s.destination).toEqual({ kind: "library", libraryId: "", sshHost: "", path: "" });
    expect(s.podUrl).toBe("");
    expect(s.key).toEqual({ source: "computer" });
    expect(s.limits).toEqual({ maxOutboxGB: 20, minFreeGB: 5 });
    expect(s.keepLocalDays).toBe(0);
    expect(s.expireUnsentDays).toBe(14);
    expect(DEFAULT_APPS.map((a) => a.bundleId)).toEqual([
      "com.anthropic.claudefordesktop",
      "live.synap.browser",
      "com.apple.mail",
      "default-browser",
    ]);
    expect(DEFAULT_APPS.find((a) => a.bundleId === "default-browser")?.windowTitle).toBe("Gmail");
  });

  it("a partial file keeps what it says and fills the rest", () => {
    const s = parseSettings({ mode: "buffer", bufferMinutes: 15, segment: { awaySeconds: 30 }, video: { codec: "hevc" }, apps: DEFAULT_APPS });
    expect(s.mode).toBe("buffer");
    expect(s.bufferMinutes).toBe(15);
    expect(s.segment).toEqual({ awaySeconds: 30, maxMinutes: 10 });
    expect(s.video).toEqual({ fps: 30, maxHeight: 1080, codec: "hevc" });
    expect(s.apps).toEqual(DEFAULT_APPS);
  });

  it("names every problem at once, and refuses unknown keys", () => {
    let message = "";
    try {
      parseSettings({ mode: "sometimes", video: { fps: 500 }, extra: 1 });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/mode:/);
    expect(message).toMatch(/video\.fps:/);
    expect(message).toMatch(/extra/);
  });

  it("refuses a destination a remote shell could misread", () => {
    expect(() => parseSettings({ destination: { kind: "library", path: "/data/x; rm -rf /" } })).toThrow(/destination\.path/);
    expect(() => parseSettings({ destination: { kind: "library", path: "/data/../etc" } })).toThrow(/destination\.path/);
    expect(() => parseSettings({ destination: { kind: "library", path: "relative/path" } })).toThrow(/destination\.path/);
    expect(() => parseSettings({ destination: { kind: "library", sshHost: "devbox -oProxyCommand=x" } })).toThrow(/destination\.sshHost/);
    expect(parseSettings({ destination: { kind: "library", sshHost: "me@devbox", path: "/data/screen-library" } }).destination).toMatchObject({
      sshHost: "me@devbox",
    });
    expect(parseSettings({ destination: { kind: "pod", workspaceId: "ws-1" } }).destination).toEqual({ kind: "pod", workspaceId: "ws-1" });
    expect(() => parseSettings({ podUrl: "not a url" })).toThrow(/podUrl/);
  });

  it("a long invalid remote path is refused in linear time (no backtracking)", () => {
    const evil = "/" + "a/".repeat(5000) + "a$";
    const started = Date.now();
    expect(REMOTE_PATH_RE.test(evil)).toBe(false);
    // 28 letters then a bad character: the old nested quantifier tried ~2^28 splits.
    expect(REMOTE_PATH_RE.test("/" + "a".repeat(28) + "!")).toBe(false);
    expect(Date.now() - started).toBeLessThan(200);
    expect(REMOTE_PATH_RE.test("/data/screen-library")).toBe(true);
    expect(REMOTE_PATH_RE.test("/data/screen-library/_incoming/")).toBe(true);
    expect(REMOTE_PATH_RE.test("/")).toBe(true);
  });

  it("a key read from a file must name the file", () => {
    expect(() => parseSettings({ key: { source: "file" } })).toThrow(/key/);
    expect(parseSettings({ key: { source: "file", file: "/Users/me/.synap/recorder.key" } }).key.source).toBe("file");
  });

  it("config set changes one dotted key, typed, and validates the whole", () => {
    const s = defaultSettings();
    expect(setSetting(s, "segment.awaySeconds", "60").segment.awaySeconds).toBe(60);
    expect(setSetting(s, "audio.mic", "true").audio.mic).toBe(true);
    expect(setSetting(s, "video.codec", "hevc").video.codec).toBe("hevc");
    expect(setSetting(s, "destination.libraryId", "lib-1").destination).toMatchObject({ libraryId: "lib-1" });
    expect(() => setSetting(s, "video.fps", "0")).toThrow(/video\.fps/);
    expect(() => setSetting(s, "nope.deeper", "1")).toThrow(/not a setting/);
    expect(() => setSetting(s, "__proto__.polluted", "1")).toThrow(/not a setting/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("apps add replaces the same rule, apps remove says what it removed", () => {
    let s = parseSettings({ apps: DEFAULT_APPS });
    s = addApp(s, { bundleId: "com.apple.Notes", name: "Notes" });
    s = addApp(s, { bundleId: "com.apple.Notes", name: "Notes again" });
    expect(s.apps.filter((a) => a.bundleId === "com.apple.Notes")).toEqual([{ bundleId: "com.apple.Notes", name: "Notes again" }]);
    const byName = removeApp(s, "mail");
    expect(byName.removed.map((a) => a.bundleId)).toEqual(["com.apple.mail"]);
    expect(byName.settings.apps.some((a) => a.bundleId === "com.apple.mail")).toBe(false);
    expect(removeApp(s, "com.nobody.app").removed).toEqual([]);
  });

  it("writes the file once with the defaults, reads it back, and a broken file is an error, never the defaults", () => {
    const paths = recorderPaths(tmpHome());
    expect(fs.existsSync(paths.settings)).toBe(false);
    const first = ensureSettings(paths);
    expect(fs.existsSync(paths.settings)).toBe(true);
    expect((fs.statSync(paths.settings).mode & 0o777).toString(8)).toBe("600");
    saveSettings({ ...first, mode: "buffer" }, paths);
    expect(loadSettings(paths).mode).toBe("buffer");
    fs.writeFileSync(paths.settings, "{ not json");
    expect(() => loadSettings(paths)).toThrow(/could not be read/);
  });
});
