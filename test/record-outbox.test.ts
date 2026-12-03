/**
 * `synap record send`: the outbox's state machine with the copy (rsync) and
 * the library door mocked, on real files in a temp folder.
 *
 * What each case rules out:
 *  - D7: the Mac's copy is deleted ONLY once the door answers a row; a copy
 *    or door failure, a running job, a proposal, a refusal all keep it;
 *  - a failed step is retried after a backoff, from the step that failed
 *    (the copy is not redone once it succeeded);
 *  - a proposal waits for the person: approved → the door is asked again,
 *    declined → refused (kept, never retried by itself);
 *  - only safe clip names reach rsync (a remote shell reads the path);
 *  - buffer mode deletes what ended before the window, and keeps a sidecar
 *    it cannot read.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  backoffMinutes,
  expireUnsent,
  isSafeClipName,
  listClips,
  moveToOutbox,
  pruneBuffer,
  readSendState,
  selectForKeep,
  sendPass,
  type ClipSidecar,
  type Deliverer,
  type ProposalOutcome,
  type SendDeps,
} from "../src/lib/recorder/outbox.js";
import { classifyAddAnswer, type AddOutcome } from "../src/lib/recorder/library-door.js";

let root: string;
let outbox: string;
let clock: Date;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rec-outbox-"));
  outbox = path.join(root, "outbox");
  fs.mkdirSync(outbox);
  clock = new Date("2026-12-03T18:00:00.000Z");
});

function sidecar(name: string, endedAt = "2026-12-03T17:59:00.000Z"): ClipSidecar {
  return {
    name,
    app: "Mail",
    bundleId: "com.apple.mail",
    windowTitle: "Inbox",
    startedAt: "2026-12-03T17:50:00.000Z",
    endedAt,
    durationMs: 540_000,
    device: "MacBook",
    width: 1662,
    height: 1080,
    fps: 30,
    codec: "h264",
    bytes: 5,
  };
}

function writeClip(dir: string, name: string, endedAt?: string): void {
  fs.writeFileSync(path.join(dir, `${name}.mp4`), "video");
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(sidecar(name, endedAt)));
}

function deps(answers: { add?: Array<AddOutcome | Error>; poll?: AddOutcome[]; proposal?: ProposalOutcome[]; copy?: Array<Error | null> } = {}) {
  const calls = { copy: [] as string[][], add: [] as string[], rounds: [] as number[], poll: [] as string[], approval: [] as string[] };
  const next = <T>(list: T[] | undefined, what: string): T => {
    if (!list || list.length === 0) throw new Error(`unexpected ${what}`);
    return list.shift()!;
  };
  const deliverer: Deliverer = {
    copiesFirst: true,
    add: async (clip, sha, round) => {
      calls.add.push(`${clip.name}:${sha}`);
      calls.rounds.push(round);
      const a = next(answers.add, "add");
      if (a instanceof Error) throw a;
      return a;
    },
    poll: async (id) => {
      calls.poll.push(id);
      return next(answers.poll, "poll");
    },
    afterApproval: async (clip) => {
      calls.approval.push(clip.name);
      const a = next(answers.add, "add after approval");
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const d: SendDeps = {
    now: () => clock,
    sha256: async () => "a".repeat(64),
    copy: async (files, host, dir) => {
      calls.copy.push([...files.map((f) => path.basename(f)), `${host}:${dir}`]);
      const r = next(answers.copy ?? [null, null, null, null], "copy");
      if (r) throw r;
    },
    deliverer,
    proposalOutcome: async () => next(answers.proposal, "proposal read"),
    remote: { host: "devbox", incomingDir: "/data/screen-library/_incoming" },
    keepLocalDays: 0,
    sentDir: path.join(root, "sent"),
    ledgerFile: path.join(root, "sent.jsonl"),
    destination: "library:lib-1",
  };
  return { d, calls };
}

const NAME = "20261203T175000Z_mail_macbook";
const ROW = {
  key: "a".repeat(64),
  title: "Mail: Inbox",
  values: { sha256: "a".repeat(64) },
  location: { path: "devbox:/data/screen-library/clips/2026/12/a.mp4" },
};
const exists = (name: string, dir = outbox) => fs.existsSync(path.join(dir, `${name}.mp4`));

describe("the sender", () => {
  it("copies the video to _incoming, indexes it, then deletes the Mac's copy and writes the ledger", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "added", row: ROW }] });
    const [r] = await sendPass(outbox, d);
    expect(r).toMatchObject({ name: NAME, result: "sent", row: ROW });
    expect(calls.copy).toEqual([[`${NAME}.mp4`, "devbox:/data/screen-library/_incoming"]]);
    expect(calls.add).toEqual([`${NAME}:${"a".repeat(64)}`]);
    expect(exists(NAME)).toBe(false);
    expect(fs.existsSync(path.join(outbox, `${NAME}.json`))).toBe(false);
    expect(fs.existsSync(path.join(outbox, `${NAME}.send.json`))).toBe(false);
    const ledger = fs.readFileSync(path.join(root, "sent.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ledger).toEqual([expect.objectContaining({ name: NAME, sha256: "a".repeat(64), row: ROW, destination: "library:lib-1" })]);
  });

  it("keepLocalDays keeps the sent copy in sent/ instead of deleting it", async () => {
    writeClip(outbox, NAME);
    const { d } = deps({ add: [{ kind: "added", row: ROW }] });
    d.keepLocalDays = 3;
    await sendPass(outbox, d);
    expect(exists(NAME)).toBe(false);
    expect(exists(NAME, path.join(root, "sent"))).toBe(true);
  });

  it("a failed copy keeps the clip, waits a backoff, and retries the copy", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ copy: [new Error("ssh: connect to host devbox: timed out"), null], add: [{ kind: "added", row: ROW }] });
    const [first] = await sendPass(outbox, d);
    expect(first).toMatchObject({ result: "retry", error: expect.stringMatching(/timed out/) });
    expect(exists(NAME)).toBe(true);
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "pending", attempts: 1 });

    // Before the backoff: not tried again.
    const [early] = await sendPass(outbox, d);
    expect(early.result).toBe("waiting");
    expect(calls.copy).toHaveLength(1);

    clock = new Date(clock.getTime() + 61_000);
    const [second] = await sendPass(outbox, d);
    expect(second.result).toBe("sent");
    expect(calls.copy).toHaveLength(2);
    expect(exists(NAME)).toBe(false);
  });

  it("a failed door call after a good copy retries the door only, and never deletes", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [new Error("HTTP 502"), { kind: "added", row: ROW }] });
    expect((await sendPass(outbox, d))[0].result).toBe("retry");
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "copied", attempts: 1, lastError: "HTTP 502" });
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.copy).toHaveLength(1);
    expect(calls.add).toHaveLength(2);
  });

  it("an answer the door does not know is a retry, never a send", async () => {
    writeClip(outbox, NAME);
    const unknown = (() => {
      try {
        return classifyAddAnswer({ ok: true });
      } catch (err) {
        return err as Error;
      }
    })();
    expect(unknown).toBeInstanceOf(Error);
    const { d } = deps({ add: [unknown as Error] });
    expect((await sendPass(outbox, d))[0].result).toBe("retry");
    expect(exists(NAME)).toBe(true);
  });

  it("a host job still running is polled on the next pass, and the clip is kept until it answers a row", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "running", hostJobId: "job-1" }], poll: [{ kind: "running", hostJobId: "job-1" }, { kind: "added", row: ROW, duplicate: true }] });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "running", hostJobId: "job-1" });
    expect(exists(NAME)).toBe(true);
    expect((await sendPass(outbox, d))[0].result).toBe("running");
    expect(exists(NAME)).toBe(true);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.poll).toEqual(["job-1", "job-1"]);
    expect(calls.add).toHaveLength(1);
    expect(exists(NAME)).toBe(false);
  });

  it("a host job that fails is not polled forever: the next try is a NEW add round, copied again", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "running", hostJobId: "job-1" }, { kind: "added", row: ROW }] });
    d.deliverer.poll = async () => {
      throw new Error("the recipe failed (provider)");
    };
    expect((await sendPass(outbox, d))[0].result).toBe("running");
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "retry", error: expect.stringMatching(/recipe failed/) });
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "pending", round: 1 });
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.rounds).toEqual([0, 1]);
    expect(calls.copy).toHaveLength(2);
  });

  it("a proposal waits for the person; approved, the clip is copied again, the door asked again, and the clip goes once it answers a row", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({
      add: [{ kind: "proposed", proposalId: "p-1", reviewUrl: "https://pod/open/p-1" }, { kind: "added", row: ROW }],
      proposal: ["pending", "approved"],
    });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "proposed", proposalId: "p-1" });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "proposed", reviewUrl: "https://pod/open/p-1" });
    expect(exists(NAME)).toBe(true);
    expect(calls.approval).toEqual([]);
    expect(calls.copy).toHaveLength(1);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.approval).toEqual([NAME]);
    // The approved add moved the first copy out of _incoming: the same bytes go again.
    expect(calls.copy).toHaveLength(2);
    expect(exists(NAME)).toBe(false);
  });

  it("a declined proposal or a refusal keeps the clip and is not retried until --retry", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "proposed", proposalId: "p-1" }, { kind: "added", row: ROW }], proposal: ["rejected"] });
    await sendPass(outbox, d);
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "refused", reason: expect.stringMatching(/declined/) });
    expect((await sendPass(outbox, d))[0].result).toBe("refused");
    expect(exists(NAME)).toBe(true);
    expect(calls.add).toHaveLength(1);
    // --retry: copied again, then the door.
    expect(calls.copy).toHaveLength(1);
    expect((await sendPass(outbox, d, { retryRefused: true }))[0].result).toBe("sent");
    expect(calls.copy).toHaveLength(2);
  });

  it("the library's refusal says why and keeps the clip", async () => {
    writeClip(outbox, NAME);
    const { d } = deps({ add: [classifyAddAnswer({ added: false, reason: "the computer is off" })] });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "refused", reason: "the computer is off" });
    expect(exists(NAME)).toBe(true);
  });

  it("D7: a row for other bytes, or a row with no sha256, keeps the clip; a duplicate answer for THESE bytes sends it", async () => {
    writeClip(outbox, NAME);
    const other = { ...ROW, key: "b".repeat(64), values: { sha256: "b".repeat(64) } };
    const { d } = deps({
      add: [
        { kind: "added", row: other },
        { kind: "added", row: { title: "no sha" } },
        classifyAddAnswer({ added: false, row: ROW }),
      ],
    });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "retry", error: expect.stringMatching(/other bytes/) });
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "retry", error: expect.stringMatching(/does not say its sha256/) });
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 121_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(exists(NAME)).toBe(false);
  });

  it("one clip's failure does not stop the next", async () => {
    writeClip(outbox, "20261203T170000Z_mail_macbook");
    writeClip(outbox, "20261203T171000Z_mail_macbook");
    const { d } = deps({ add: [new Error("HTTP 500"), { kind: "added", row: ROW }] });
    const results = await sendPass(outbox, d);
    expect(results.map((r) => r.result)).toEqual(["retry", "sent"]);
  });
});

describe("what reaches rsync", () => {
  it("only names the recorder writes: no dots, no slashes, no shell characters", () => {
    expect(isSafeClipName(NAME)).toBe(true);
    for (const bad of ["../etc", "a b", "a;rm", "x.y", "-rf", "", "a/b", "$(id)", "a`b`"]) expect(isSafeClipName(bad)).toBe(false);
  });

  it("an unsafe or unreadable clip is skipped: never copied, never deleted", async () => {
    fs.writeFileSync(path.join(outbox, "bad name.mp4"), "v");
    fs.writeFileSync(path.join(outbox, "bad name.json"), "{}");
    fs.writeFileSync(path.join(outbox, `${NAME}.mp4`), "v");
    fs.writeFileSync(path.join(outbox, `${NAME}.json`), "{ broken");
    const { d, calls } = deps();
    const results = await sendPass(outbox, d);
    expect(results.map((r) => r.result).sort()).toEqual(["skipped", "skipped"]);
    expect(calls.copy).toEqual([]);
    expect(fs.existsSync(path.join(outbox, "bad name.mp4"))).toBe(true);
    expect(exists(NAME)).toBe(true);
  });

  it("a sidecar without its video is not a finished clip yet", () => {
    fs.writeFileSync(path.join(outbox, `${NAME}.json`), JSON.stringify(sidecar(NAME)));
    expect(listClips(outbox).clips).toEqual([]);
  });
});

describe("the door's answers", () => {
  it("reads each answer of the contract, and throws on anything else", () => {
    expect(classifyAddAnswer({ added: true, row: ROW })).toEqual({ kind: "added", row: ROW });
    expect(classifyAddAnswer({ added: false, hostJobId: "j" })).toEqual({ kind: "running", hostJobId: "j" });
    expect(classifyAddAnswer({ hostJobId: "j" })).toEqual({ kind: "running", hostJobId: "j" });
    expect(classifyAddAnswer({ added: false, reason: "no" })).toEqual({ kind: "refused", reason: "no" });
    expect(classifyAddAnswer({ added: false, row: ROW })).toEqual({ kind: "added", row: ROW, duplicate: true });
    expect(classifyAddAnswer({ status: "proposed", proposalId: "p", reviewUrl: "u" })).toEqual({ kind: "proposed", proposalId: "p", reviewUrl: "u" });
    expect(() => classifyAddAnswer({ added: true })).toThrow(/without the row/);
    expect(() => classifyAddAnswer({ status: "proposed" })).toThrow(/proposalId/);
    expect(() => classifyAddAnswer(null)).toThrow();
    expect(() => classifyAddAnswer({})).toThrow(/does not know/);
  });

  it("backs off 1, 2, 4 … minutes, capped at an hour", () => {
    expect([1, 2, 3, 4, 7, 20].map(backoffMinutes)).toEqual([1, 2, 4, 8, 60, 60]);
  });
});

describe("unsent clips expire", () => {
  it("a refused or never-approved clip is deleted N days after it ended; one still retrying, or recent, is kept", async () => {
    writeClip(outbox, "20261101T100000Z_old_refused", "2026-11-01T10:10:00.000Z");
    writeClip(outbox, "20261101T110000Z_old_proposed", "2026-11-01T11:10:00.000Z");
    writeClip(outbox, "20261101T120000Z_old_retrying", "2026-11-01T12:10:00.000Z");
    writeClip(outbox, "20261202T100000Z_new_refused", "2026-12-02T10:10:00.000Z");
    const { d } = deps({
      add: [
        { kind: "refused", reason: "no" },
        { kind: "proposed", proposalId: "p" },
        new Error("HTTP 502"),
        { kind: "refused", reason: "no" },
      ],
    });
    await sendPass(outbox, d);
    expect(expireUnsent(outbox, 14, clock).sort()).toEqual(["20261101T100000Z_old_refused", "20261101T110000Z_old_proposed"]);
    expect(exists("20261101T100000Z_old_refused")).toBe(false);
    expect(fs.existsSync(path.join(outbox, "20261101T100000Z_old_refused.send.json"))).toBe(false);
    expect(exists("20261101T120000Z_old_retrying")).toBe(true);
    expect(exists("20261202T100000Z_new_refused")).toBe(true);
  });
});

describe("files stay private", () => {
  it("the send state and the ledger are readable by this user only", async () => {
    writeClip(outbox, NAME);
    const { d } = deps({ add: [new Error("HTTP 502")] });
    await sendPass(outbox, d);
    expect((fs.statSync(path.join(outbox, `${NAME}.send.json`)).mode & 0o777).toString(8)).toBe("600");
    clock = new Date(clock.getTime() + 61_000);
    const second = deps({ add: [{ kind: "added", row: ROW }] });
    await sendPass(outbox, second.d);
    expect((fs.statSync(path.join(root, "sent.jsonl")).mode & 0o777).toString(8)).toBe("600");
  });
});

describe("buffer mode", () => {
  it("deletes the clips that ended before the last N minutes and keeps the rest", () => {
    const buffer = path.join(root, "buffer");
    fs.mkdirSync(buffer);
    writeClip(buffer, "old", "2026-12-03T17:20:00.000Z");
    writeClip(buffer, "edge", "2026-12-03T17:31:00.000Z");
    writeClip(buffer, "new", "2026-12-03T17:58:00.000Z");
    expect(pruneBuffer(buffer, 30, clock)).toEqual(["old"]);
    expect(exists("old", buffer)).toBe(false);
    expect(fs.existsSync(path.join(buffer, "old.json"))).toBe(false);
    expect(exists("edge", buffer)).toBe(true);
    expect(exists("new", buffer)).toBe(true);
  });

  it("keeps a clip whose info file it cannot read, and judges a lone video by its file time", () => {
    const buffer = path.join(root, "buffer");
    fs.mkdirSync(buffer);
    fs.writeFileSync(path.join(buffer, "unreadable.mp4"), "v");
    fs.writeFileSync(path.join(buffer, "unreadable.json"), JSON.stringify({ endedAt: "not a date" }));
    fs.writeFileSync(path.join(buffer, "broken.mp4"), "v");
    fs.writeFileSync(path.join(buffer, "broken.json"), "{ not json");
    fs.writeFileSync(path.join(buffer, "lone.mp4"), "v");
    const longAgo = new Date(clock.getTime() - 2 * 3_600_000);
    fs.utimesSync(path.join(buffer, "lone.mp4"), longAgo, longAgo);
    fs.writeFileSync(path.join(buffer, "fresh.mp4"), "v");
    fs.utimesSync(path.join(buffer, "fresh.mp4"), clock, clock);
    expect(pruneBuffer(buffer, 30, clock)).toEqual(["lone"]);
    expect(exists("unreadable", buffer)).toBe(true);
    expect(exists("broken", buffer)).toBe(true);
    expect(exists("fresh", buffer)).toBe(true);
  });

  it("keep moves the clips that ended inside the window into the outbox", () => {
    const buffer = path.join(root, "buffer");
    fs.mkdirSync(buffer);
    writeClip(buffer, "before", "2026-12-03T17:40:00.000Z");
    writeClip(buffer, "inside", "2026-12-03T17:56:00.000Z");
    const picked = selectForKeep(listClips(buffer).clips, 5, clock);
    expect(picked.map((c) => c.name)).toEqual(["inside"]);
    expect(moveToOutbox(picked, outbox)).toEqual(["inside"]);
    expect(exists("inside")).toBe(true);
    expect(exists("inside", buffer)).toBe(false);
    expect(exists("before", buffer)).toBe(true);
  });
});
