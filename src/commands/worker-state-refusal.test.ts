/** A GitHub refusal's back-off and its mark, and the waker's persisted memory (worker-state.ts). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadWakerWoken,
  refusalHoldMs,
  refusalStands,
  refusedMarks,
  refusedSessionIds,
  saveState,
  saveWakerWoken,
  wakeMark,
} from "./worker-state.js";
import { REFUSED_MAX_MS, REWAKE_MS } from "./worker-timeouts.js";

let home: string;
let oldHome: string | undefined;
beforeEach(() => {
  oldHome = process.env.HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-home-")));
  process.env.HOME = home;
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
});

describe("a refusal's hold doubles per consecutive refusal of the same code", () => {
  it("15 min, 30, 60, 120, then 240 at most", () => {
    expect([1, 2, 3, 4, 5, 6, 40].map((tries) => refusalHoldMs({ tries }) / 60_000)).toEqual([15, 30, 60, 120, 240, 240, 240]);
    expect(refusalHoldMs({})).toBe(REWAKE_MS);
    expect(refusalHoldMs({ tries: 99 })).toBe(REFUSED_MAX_MS);
  });

  it("stands for its own hold, and ends at once when the pod's mark is not the one it was made under", () => {
    const at = new Date(1_000_000).toISOString();
    const r = { at, tries: 3, mark: "open|a|b" };
    expect(refusalStands(r, 1_000_000 + 59 * 60_000)).toBe(true);
    expect(refusalStands(r, 1_000_000 + 61 * 60_000)).toBe(false);
    expect(refusalStands(r, 1_000_000 + 60_000, "open|a|b")).toBe(true);
    expect(refusalStands(r, 1_000_000 + 60_000, "open|a|c")).toBe(false); // the pod's mark moved
    expect(refusalStands({ at, tries: 3 }, 1_000_000 + 60_000, "open|a|c")).toBe(true); // a record with no mark: time only
  });

  it("the waker's view: the id stays refused for its hold, its mark is offered for the moved-mark check", () => {
    const t = Date.now();
    saveState("w", {
      runs: {},
      refused: { s1: { protocol: "code", why: "github", at: new Date(t - 20 * 60_000).toISOString(), code: "X", tries: 2, mark: wakeMark({ signalAt: "1" }) } },
    });
    expect([...refusedSessionIds("w", new Set(["code"] as const), t)]).toEqual(["s1"]); // 20 min into 30
    expect(refusedMarks("w", t).get("s1")).toBe(wakeMark({ signalAt: "1" }));
    expect([...refusedSessionIds("w", new Set(["code"] as const), t + 11 * 60_000)]).toEqual([]);
  });
});

describe("the waker's memory", () => {
  it("is kept by a temp file and a rename, read back whole, and an unreadable file is an empty memory", () => {
    const file = path.join(home, ".synap", "waker", "woken.json");
    expect(loadWakerWoken(file)).toEqual({});
    const woken = { "a-1": { sessions: ["s-1"], at: 5, marks: { "s-1": "open||" }, unlaunched: ["s-1"] } };
    saveWakerWoken(woken, file);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    expect(loadWakerWoken(file)).toEqual(woken);
    fs.writeFileSync(file, "{not json");
    expect(loadWakerWoken(file)).toEqual({});
  });
});
