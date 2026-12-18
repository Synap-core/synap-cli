/**
 * The status line's 4th line, for each state, from fixtures. Pure: time and
 * width are arguments.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { buildNowLine, readRegistry, visibleLength, type RegistryEntry } from "./now-line.js";
import type { OpenTask } from "./transcript-index.js";

const NOW = Date.parse("2026-10-29T12:00:00Z");
const min = (m: number) => NOW - m * 60_000;
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const reg = (status: string, extra: Partial<RegistryEntry> = {}): RegistryEntry => ({
  sessionId: "s1",
  pid: 1,
  status,
  statusUpdatedAt: min(4),
  startedAt: min(600),
  ...extra,
});
const task = (description: string, startedMin: number, extra: Partial<OpenTask> = {}): OpenTask => ({
  kind: "bash",
  description,
  toolUseId: `t-${description}`,
  startedAt: min(startedMin),
  ...extra,
});
const line = (over: Partial<Parameters<typeof buildNowLine>[0]>) =>
  plain(buildNowLine({ now: NOW, registry: reg("idle"), open: [], ...over }));

describe("the four states", () => {
  it("needs you: the registry says waiting, with what for", () => {
    expect(line({ registry: reg("waiting", { waitingFor: "permission prompt" }) })).toBe("✋ needs you · permission prompt");
  });

  it("working: busy, with its age, then the open waits", () => {
    expect(line({ registry: reg("busy") })).toBe("▶ working · 4m");
    expect(line({ registry: reg("busy"), open: [task("Run the suite", 3)] })).toBe("▶ working · 4m · ⏳ 1 · Run the suite 3m");
  });

  it("waiting on n: idle (turn over) with open waits", () => {
    const out = line({ registry: reg("shell"), open: [task("Serve the build", 10), task("Audit", 7, { kind: "agent" })] });
    expect(out).toBe("⏳ waiting on 2 · Serve the build 10m · Audit 7m");
  });

  it("stopped: idle with nothing open, and how long since", () => {
    expect(line({ registry: reg("idle") })).toBe("■ stopped · nothing running · 4m");
  });

  it("no registry entry at all says so instead of guessing", () => {
    expect(line({ registry: null })).toBe("○ no session status");
  });
});

describe("which background tasks count", () => {
  it("a task from before this Claude Code process started is not shown (it died with that process)", () => {
    expect(line({ registry: reg("busy", { startedAt: min(5) }), open: [task("old", 30)] })).toBe("▶ working · 4m");
  });

  it("idle means no live background shell, so open shells are dropped; agents and teammates stay", () => {
    const open = [task("Serve the build", 10), task("Audit", 10, { kind: "agent" }), task("@lane-a", 9, { kind: "teammate" })];
    expect(line({ registry: reg("idle"), open })).toBe("⏳ waiting on 2 · Audit 10m · @lane-a 9m");
    expect(line({ registry: reg("shell"), open })).toContain("Serve the build");
  });
});

describe("width", () => {
  it("caps the line to the width, saying how many more there are", () => {
    const open = Array.from({ length: 8 }, (_, i) => task(`Background job number ${i}`, 20 - i, { kind: "agent" }));
    const out = line({ registry: reg("idle"), open, width: 100 });
    expect(visibleLength(out)).toBeLessThanOrEqual(100);
    expect(out).toMatch(/· \+\d more$/);
    expect(out.startsWith("⏳ waiting on 8 · Background job number 0")).toBe(true);
  });

  it("defaults to 120 columns", () => {
    const open = Array.from({ length: 20 }, (_, i) => task(`Job ${i} with a long description`, 20, { kind: "agent" }));
    expect(visibleLength(line({ registry: reg("idle"), open }))).toBeLessThanOrEqual(120);
  });
});

describe("helpers", () => {
  it("readRegistry picks the file for this conversation, newest status when several", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synap-reg-"));
    fs.writeFileSync(path.join(dir, "1.json"), JSON.stringify({ pid: 1, sessionId: "a", status: "idle", statusUpdatedAt: 5 }));
    fs.writeFileSync(path.join(dir, "2.json"), JSON.stringify({ pid: 2, sessionId: "a", status: "busy", statusUpdatedAt: 9 }));
    fs.writeFileSync(path.join(dir, "3.json"), JSON.stringify({ pid: 3, sessionId: "b", status: "waiting", statusUpdatedAt: 99 }));
    fs.writeFileSync(path.join(dir, "3.abc.key"), "not json");
    expect(readRegistry("a", dir)?.status).toBe("busy");
    expect(readRegistry("z", dir)).toBeNull();
    expect(readRegistry("a", path.join(dir, "missing"))).toBeNull();
  });
});

describe("no task or prompt text reaches the terminal with its control characters", () => {
  it("a task description and a waitingFor are printed inert", () => {
    const raw = buildNowLine({
      now: NOW,
      registry: reg("busy"),
      open: [task("run\x1b]0;pwned\x07 \x1b[2Jtests", 3)],
    });
    expect(raw).not.toContain("\x1b]0;");
    expect(raw).not.toContain("\x1b[2J");
    expect(raw).not.toContain("\x07");
    expect(plain(raw)).toContain("[2Jtests");
    const asked = buildNowLine({ now: NOW, registry: reg("waiting", { waitingFor: "allow\x1b[8m rm" }), open: [] });
    expect(asked).not.toContain("\x1b[8m");
  });
});
