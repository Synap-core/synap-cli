/**
 * `synap record` on the Mac, without touching it: which release `install`
 * picks, the two launchd agents' plists, the remote checks before any
 * rsync/ssh, and how `promote` finds a sent clip in the library.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  APP_LABEL,
  SENDER_LABEL,
  appAgentPlist,
  assertRemote,
  pickRecorderRelease,
  plistCliEntry,
  senderAgentPlist,
  signatureFacts,
  signatureRefusal,
} from "../src/lib/recorder/system.js";
import { spawnSync } from "node:child_process";
import { findLedgerLine, libraryPathOf, resolveBundleId, takeLock } from "../src/commands/record.js";
import { parseSettings } from "../src/lib/recorder/settings.js";

const asset = (name: string) => ({ name, browser_download_url: `https://github.com/x/releases/download/t/${name}` });

describe("install picks the newest recorder release", () => {
  it("skips the CLI's other releases, drafts, and releases without the zip", () => {
    const picked = pickRecorderRelease([
      { tag_name: "v1.14.0", assets: [asset("SynapRecorder.zip")] },
      { tag_name: "recorder-v0.3.0", draft: true, assets: [asset("SynapRecorder.zip")] },
      { tag_name: "recorder-v0.2.0", assets: [asset("notes.txt")] },
      { tag_name: "recorder-v0.1.1", assets: [asset("SynapRecorder.zip"), asset("SynapRecorder.zip.sha256")] },
      { tag_name: "recorder-v0.1.0", assets: [asset("SynapRecorder.zip")] },
    ]);
    expect(picked).toEqual({
      tag: "recorder-v0.1.1",
      zipUrl: "https://github.com/x/releases/download/t/SynapRecorder.zip",
      shaUrl: "https://github.com/x/releases/download/t/SynapRecorder.zip.sha256",
    });
    expect(pickRecorderRelease([])).toBeNull();
    expect(() => pickRecorderRelease({ message: "rate limited" })).toThrow(/list of releases/);
  });
});

describe("the launchd agents", () => {
  it("the app runs at login and is restarted only when it did not quit cleanly", () => {
    const xml = appAgentPlist("/Users/me/Applications/SynapRecorder.app", "/Users/me/.synap/recorder/app.log");
    expect(xml).toContain(`<string>${APP_LABEL}</string>`);
    expect(xml).toContain("<string>/Users/me/Applications/SynapRecorder.app/Contents/MacOS/SynapRecorder</string>");
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(xml).toMatch(/<key>Umask<\/key>\s*<integer>63<\/integer>/);
  });

  it("status reads back which CLI the sender runs", () => {
    const xml = senderAgentPlist("/opt/node/bin/node", "/usr/local/lib/node_modules/@synap-core/cli/dist/index.js", "/tmp/s.log");
    expect(plistCliEntry(xml)).toBe("/usr/local/lib/node_modules/@synap-core/cli/dist/index.js");
    expect(xml).toMatch(/<key>Umask<\/key>\s*<integer>63<\/integer>/);
    expect(plistCliEntry("<plist/>")).toBeNull();
  });

  it("the sender runs `record send --quiet` every minute with this node and this CLI, escaped", () => {
    const xml = senderAgentPlist("/opt/node/bin/node", "/Users/me/<cli>&/index.js", "/tmp/s.log");
    expect(xml).toContain(`<string>${SENDER_LABEL}</string>`);
    expect(xml).toMatch(/<key>StartInterval<\/key>\s*<integer>60<\/integer>/);
    expect(xml).toContain("<string>/Users/me/&lt;cli&gt;&amp;/index.js</string>");
    const args = xml.split("<key>ProgramArguments</key>")[1]!.split("</array>")[0]!;
    expect([...args.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1])).toEqual([
      "/opt/node/bin/node",
      "/Users/me/&lt;cli&gt;&amp;/index.js",
      "record",
      "send",
      "--quiet",
    ]);
  });
});

describe("what may reach a remote shell", () => {
  it("refuses a host or a path a shell could misread", () => {
    expect(() => assertRemote("devbox", "/data/screen-library/_incoming")).not.toThrow();
    expect(() => assertRemote("me@devbox", "/data/x.mp4")).not.toThrow();
    expect(() => assertRemote("-oProxyCommand=sh", "/data")).toThrow(/host/);
    expect(() => assertRemote("devbox", "/data/$(id)")).toThrow(/path/);
    expect(() => assertRemote("devbox", "/data/../etc")).toThrow(/path/);
    expect(() => assertRemote("devbox", "data")).toThrow(/path/);
  });

  it("a host can never be read as an ssh option, even through user@", () => {
    expect(() => assertRemote("-v@devbox", "/data")).toThrow(/host/);
    expect(() => parseSettings({ destination: { kind: "library", sshHost: "-oProxyCommand=x@devbox" } })).toThrow(/sshHost/);
  });

  it("an app name is turned into a bundle id only from letters, digits and spaces", async () => {
    await expect(resolveBundleId("com.apple.mail")).resolves.toEqual({ bundleId: "com.apple.mail" });
    await expect(resolveBundleId("default-browser")).resolves.toEqual({ bundleId: "default-browser" });
    if (process.platform === "darwin") {
      await expect(resolveBundleId('Mail" & do shell script "id')).rejects.toThrow(/not an app name/);
    } else {
      await expect(resolveBundleId("Mail")).rejects.toThrow(/not a bundle id/);
    }
  });
});

describe("promote finds a sent clip", () => {
  it("by name or sha256 prefix, and reads the library path from the row", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-ledger-"));
    const ledger = path.join(dir, "sent.jsonl");
    const sha1 = "1".repeat(64);
    const sha2 = "2".repeat(64);
    fs.writeFileSync(
      ledger,
      [
        { name: "clip-a", sha256: sha1, row: { location: { path: "devbox:/data/screen-library/clips/2026/12/one.mp4" } } },
        { name: "clip-b", sha256: sha2, row: { location: { path: "/data/screen-library/clips/2026/12/two.mp4" } } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n"
    );
    expect(findLedgerLine(ledger, "clip-a")?.sha256).toBe(sha1);
    expect(findLedgerLine(ledger, "22222222")?.name).toBe("clip-b");
    expect(findLedgerLine(ledger, "2222")).toBeNull(); // a prefix under 8 characters names nothing
    expect(findLedgerLine(ledger, "nope")).toBeNull();
    expect(libraryPathOf(findLedgerLine(ledger, "clip-a")?.row)).toBe("/data/screen-library/clips/2026/12/one.mp4");
    expect(libraryPathOf(findLedgerLine(ledger, "clip-b")?.row)).toBe("/data/screen-library/clips/2026/12/two.mp4");
    expect(libraryPathOf({})).toBeNull();
  });
});

describe("one sender at a time", () => {
  it("a live holder keeps its lock however old; a dead holder's lock is taken over; release removes only our own", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-lock-"));
    const lock = path.join(dir, "send.lock");

    // A live holder (this test's parent process): never taken over, even when old.
    fs.writeFileSync(lock, String(process.ppid));
    const old = new Date(Date.now() - 24 * 3_600_000);
    fs.utimesSync(lock, old, old);
    expect(takeLock(lock)).toBeNull();
    expect(fs.readFileSync(lock, "utf8")).toBe(String(process.ppid));

    // A dead holder: taken over.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    fs.writeFileSync(lock, String(dead));
    const release = takeLock(lock);
    expect(release).not.toBeNull();
    expect(fs.readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(takeLock(lock)).toBeNull(); // we hold it now: a second take is refused
    expect(fs.readdirSync(dir)).toEqual(["send.lock"]); // nothing left aside

    // Someone else's lock in its place: our release leaves it alone.
    fs.writeFileSync(lock, String(process.ppid));
    release!();
    expect(fs.readFileSync(lock, "utf8")).toBe(String(process.ppid));

    // Ours: released.
    fs.rmSync(lock);
    const mine = takeLock(lock)!;
    mine();
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe("install checks the app it puts on the Mac", () => {
  const ADHOC = "Executable=/x/SynapRecorder\nIdentifier=live.synap.recorder\nFormat=app bundle\nCodeDirectory v=20400 size=1 flags=0x20002(adhoc,linker-signed) hashes=1\nSignature=adhoc\nTeamIdentifier=not set\n";
  const SIGNED = "Identifier=live.synap.recorder\nAuthority=Developer ID Application: Someone (TEAM123456)\nTeamIdentifier=TEAM123456\nRuntime Version=26.0.0\n";

  it("reads codesign's facts", () => {
    expect(signatureFacts(ADHOC)).toEqual({ identifier: "live.synap.recorder", teamId: null, adhoc: true });
    expect(signatureFacts(SIGNED)).toEqual({ identifier: "live.synap.recorder", teamId: "TEAM123456", adhoc: false });
  });

  it("refuses another app, an ad-hoc build without --allow-adhoc, and a Developer ID build from another or unknown team", () => {
    expect(signatureRefusal(signatureFacts(SIGNED.replace("live.synap.recorder", "com.evil.app")), { expectedTeamId: "TEAM123456" })).toMatch(/com\.evil\.app/);
    expect(signatureRefusal(signatureFacts(ADHOC), {})).toMatch(/--allow-adhoc/);
    expect(signatureRefusal(signatureFacts(ADHOC), { allowAdhoc: true })).toBeNull();
    expect(signatureRefusal(signatureFacts(SIGNED), { expectedTeamId: "OTHER00000" })).toMatch(/not OTHER00000/);
    expect(signatureRefusal(signatureFacts(SIGNED), {})).toMatch(/not 8H6P3KBBGK/);
    expect(signatureRefusal(signatureFacts(SIGNED), { expectedTeamId: "TEAM123456" })).toBeNull();
  });

  it("accepts an official build signed by the recorder's team with no --team-id", () => {
    expect(signatureRefusal(signatureFacts(SIGNED.replaceAll("TEAM123456", "8H6P3KBBGK")), {})).toBeNull();
  });
});
