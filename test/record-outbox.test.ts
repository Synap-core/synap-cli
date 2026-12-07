/**
 * `synap record send`: the outbox's state machine with the upload (a pod
 * file) and the library door mocked at the seam (`Deliverer`), on real files
 * in a temp folder. The clip travels through the pod (backend#1680): stored
 * as a pod file, then `library.add` names that file.
 *
 * What each case rules out:
 *  - D7: the Mac's copy is deleted ONLY once the door answers a row for THESE
 *    bytes; an upload or door failure, a running job, a proposal, a refusal
 *    all keep it;
 *  - the upload comes before the add, and the add names the file it stored;
 *  - a failed step is retried after a backoff, from the step that failed
 *    (the upload is not redone once it succeeded);
 *  - a failed host job's next round reuses the pod file while the pod keeps
 *    it, and a refusal of that reuse is tried once with a fresh upload;
 *  - a proposal waits for the person: the file's, approved → its id, then the
 *    add; the add's, approved → the bytes go again and the add answers the row;
 *    declined → refused (kept, never retried by itself);
 *  - only safe clip names are read; buffer mode deletes what ended before the
 *    window, and keeps a sidecar it cannot read.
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
import { classifyAddAnswer, type AddOutcome, type PendingUpload, type UploadOutcome } from "../src/lib/recorder/library-door.js";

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

function deps(
  answers: {
    add?: Array<AddOutcome | Error>;
    poll?: AddOutcome[];
    proposal?: ProposalOutcome[];
    upload?: Array<UploadOutcome | Error>;
    landed?: string[];
    approvedRun?: Array<AddOutcome | Error>;
  } = {}
) {
  const calls = {
    upload: [] as string[],
    pending: [] as Array<PendingUpload | undefined>,
    add: [] as string[],
    files: [] as Array<string | undefined>,
    rounds: [] as number[],
    poll: [] as string[],
    landed: [] as string[],
    approved: [] as string[],
  };
  const next = <T>(list: T[] | undefined, what: string): T => {
    if (!list || list.length === 0) throw new Error(`unexpected ${what}`);
    return list.shift()!;
  };
  let files = 0;
  const uploads = answers.upload ?? [];
  const deliverer: Deliverer = {
    upload: async (clip, _sha, hooks) => {
      calls.upload.push(clip.name);
      calls.pending.push(hooks.pending);
      // Each upload stores a NEW pod file unless the test says otherwise.
      const a = uploads.length ? uploads.shift()! : ({ kind: "stored", fileId: `file-${++files}` } as UploadOutcome);
      if (a instanceof Error) throw a;
      return a;
    },
    uploadApproved: async (proposalId) => {
      calls.landed.push(proposalId);
      return next(answers.landed, "landed file");
    },
    add: async (clip, sha, round, fileId) => {
      calls.add.push(`${clip.name}:${sha}`);
      calls.rounds.push(round);
      calls.files.push(fileId);
      const a = next(answers.add, "add");
      if (a instanceof Error) throw a;
      return a;
    },
    poll: async (id) => {
      calls.poll.push(id);
      return next(answers.poll, "poll");
    },
    afterApproval: async (_clip, _sha, proposalId) => {
      calls.approved.push(proposalId);
      const a = next(answers.approvedRun, "the approved run's answer");
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const d: SendDeps = {
    now: () => clock,
    sha256: async () => "a".repeat(64),
    deliverer,
    proposalOutcome: async () => next(answers.proposal, "proposal read"),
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
  it("stores the clip as a pod file, adds THAT file, then deletes the Mac's copy and writes the ledger", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "added", row: ROW }] });
    const [r] = await sendPass(outbox, d);
    expect(r).toMatchObject({ name: NAME, result: "sent", row: ROW });
    expect(calls.upload).toEqual([NAME]);
    expect(calls.add).toEqual([`${NAME}:${"a".repeat(64)}`]);
    expect(calls.files).toEqual(["file-1"]);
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

  it("a failed upload keeps the clip, waits a backoff, and retries the upload", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ upload: [new Error("the upload to storage answered HTTP 503")], add: [{ kind: "added", row: ROW }] });
    const [first] = await sendPass(outbox, d);
    expect(first).toMatchObject({ result: "retry", error: expect.stringMatching(/HTTP 503/) });
    expect(exists(NAME)).toBe(true);
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "pending", attempts: 1 });
    expect(calls.add).toEqual([]);

    // Before the backoff: not tried again.
    const [early] = await sendPass(outbox, d);
    expect(early.result).toBe("waiting");
    expect(calls.upload).toHaveLength(1);

    clock = new Date(clock.getTime() + 61_000);
    const [second] = await sendPass(outbox, d);
    expect(second.result).toBe("sent");
    expect(calls.upload).toHaveLength(2);
    expect(exists(NAME)).toBe(false);
  });

  it("a failed door call after a good upload retries the door only, with the same file, and never deletes", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [new Error("HTTP 502"), { kind: "added", row: ROW }] });
    expect((await sendPass(outbox, d))[0].result).toBe("retry");
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "uploaded", fileId: "file-1", attempts: 1, lastError: "HTTP 502" });
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.upload).toHaveLength(1);
    expect(calls.files).toEqual(["file-1", "file-1"]);
    expect(calls.rounds).toEqual([0, 0]);
  });

  it("a clip the system holds (too big, a library in no space) is kept, said why, tried again later, NEVER expired", async () => {
    writeClip(outbox, NAME, "2026-11-01T10:10:00.000Z");
    const { d, calls } = deps({ upload: [{ kind: "held", reason: "the clip is 600 MB" }, { kind: "held", reason: "the clip is 600 MB" }] });
    const [r] = await sendPass(outbox, d);
    expect(r).toMatchObject({ result: "held", reason: "the clip is 600 MB" });
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "held", resumeStage: "pending", lastError: "the clip is 600 MB" });
    expect(calls.add).toEqual([]);
    // Waiting: not tried again before its time; a month old, it is still never expired.
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "held" });
    expect(calls.upload).toHaveLength(1);
    expect(expireUnsent(outbox, 14, clock)).toEqual([]);
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "held" });
    expect(calls.upload).toHaveLength(2);
  });

  it("an add the tool cannot take yet (target_missing: no file param) waits with its pod file, never refused or expired", async () => {
    writeClip(outbox, NAME, "2026-11-01T10:10:00.000Z");
    const { d, calls } = deps({ add: [{ kind: "held", reason: "takes no pod file (target_missing)" }, { kind: "added", row: ROW }] });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "held", reason: expect.stringMatching(/target_missing/) });
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "held", resumeStage: "uploaded", fileId: "file-1" });
    expect(expireUnsent(outbox, 14, clock)).toEqual([]);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.upload).toHaveLength(1);
    expect(calls.files).toEqual(["file-1", "file-1"]);
  });

  it("a pass cut between the PUT and the store's answer: the next pass hands the kept upload back, never a blind second upload", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "added", row: ROW }] });
    const upload = d.deliverer.upload!;
    let first = true;
    d.deliverer.upload = async (clip, sha, hooks) => {
      if (first) {
        first = false;
        hooks.remember({ uploadToken: "tok-1", title: "Screen recording x · relay ab12" });
        throw new Error("the store's reply was lost");
      }
      return upload(clip, sha, hooks);
    };
    expect((await sendPass(outbox, d))[0].result).toBe("retry");
    expect(readSendState(outbox, NAME)?.pendingUpload).toEqual({ uploadToken: "tok-1", title: "Screen recording x · relay ab12" });
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.pending).toEqual([{ uploadToken: "tok-1", title: "Screen recording x · relay ab12" }]);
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

  it("a host job that fails is not polled forever: a NEW add round with the pod file the pod still keeps", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "running", hostJobId: "job-1" }, { kind: "added", row: ROW }] });
    d.deliverer.poll = async () => {
      throw new Error("the recipe failed (provider)");
    };
    expect((await sendPass(outbox, d))[0].result).toBe("running");
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "retry", error: expect.stringMatching(/recipe failed/) });
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "uploaded", round: 1, fileId: "file-1", fileReused: true });
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.rounds).toEqual([0, 1]);
    expect(calls.files).toEqual(["file-1", "file-1"]);
    expect(calls.upload).toHaveLength(1);
  });

  it("an old pod file is not reused (the pod may have expired it): the next round uploads again", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "running", hostJobId: "job-1" }, { kind: "added", row: ROW }] });
    expect((await sendPass(outbox, d))[0].result).toBe("running");
    clock = new Date(clock.getTime() + 6 * 86_400_000 + 1);
    d.deliverer.poll = async () => {
      throw new Error("the recipe failed (provider)");
    };
    expect((await sendPass(outbox, d))[0].result).toBe("retry");
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "pending", round: 1 });
    expect(readSendState(outbox, NAME)?.fileId).toBeUndefined();
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.files).toEqual(["file-1", "file-2"]);
  });

  it("a refusal of an add that reused a file is tried once with a fresh upload, then counts", async () => {
    writeClip(outbox, NAME);
    const gone = classifyAddAnswer({ added: false, reason: "The pod file file-1 is not one of your own stored files" });
    const { d, calls } = deps({ add: [{ kind: "running", hostJobId: "job-1" }, gone, { kind: "added", row: ROW }] });
    await sendPass(outbox, d);
    d.deliverer.poll = async () => {
      throw new Error("the recipe failed (provider)");
    };
    await sendPass(outbox, d);
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "retry", error: expect.stringMatching(/uploaded again/) });
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "pending", fileReused: false });
    expect(exists(NAME)).toBe(true);
    clock = new Date(clock.getTime() + 10 * 60_000);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.files).toEqual(["file-1", "file-1", "file-2"]);
  });

  it("the file's proposal waits for the person; approved, its id is read and THAT file is added", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({
      upload: [{ kind: "proposed", proposalId: "pf-1", reviewUrl: "https://pod/open/pf-1" }],
      proposal: ["pending", "approved"],
      landed: ["file-landed"],
      add: [{ kind: "added", row: ROW }],
    });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "proposed", proposalId: "pf-1" });
    expect(readSendState(outbox, NAME)).toMatchObject({ stage: "proposed", proposalFor: "upload" });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "proposed", reviewUrl: "https://pod/open/pf-1" });
    expect(calls.add).toEqual([]);
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.landed).toEqual(["pf-1"]);
    expect(calls.files).toEqual(["file-landed"]);
    expect(calls.upload).toHaveLength(1);
    expect(exists(NAME)).toBe(false);
  });

  it("a governed add: approved, the APPROVED run is polled to its row; never a new upload or a second add", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({
      add: [{ kind: "proposed", proposalId: "p-1", reviewUrl: "https://pod/open/p-1" }],
      proposal: ["pending", "approved", "approved"],
      approvedRun: [new Error("proposal p-1 was approved, but the pod does not say what its run did yet"), { kind: "running", hostJobId: "job-9" }],
      poll: [{ kind: "added", row: ROW }],
    });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "proposed", proposalId: "p-1" });
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "proposed", reviewUrl: "https://pod/open/p-1" });
    // Approved, its run not recorded yet: kept, asked again.
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "retry", error: expect.stringMatching(/does not say/) });
    clock = new Date(clock.getTime() + 61_000);
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "running", hostJobId: "job-9" });
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.approved).toEqual(["p-1", "p-1"]);
    expect(calls.poll).toEqual(["job-9"]);
    expect(calls.upload).toHaveLength(1);
    expect(calls.add).toHaveLength(1);
    expect(exists(NAME)).toBe(false);
  });

  it("--retry of a refused clip adds again with its pod file while the pod keeps it, uploaded again only once it may be gone", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [classifyAddAnswer({ added: false, reason: "the computer is off" }), { kind: "added", row: ROW }] });
    expect((await sendPass(outbox, d))[0].result).toBe("refused");
    expect((await sendPass(outbox, d, { retryRefused: true }))[0].result).toBe("sent");
    expect(calls.upload).toHaveLength(1);
    expect(calls.files).toEqual(["file-1", "file-1"]);
    expect(calls.rounds).toEqual([0, 1]);
    // Six days on, the pod may have swept it: a new upload.
    writeClip(outbox, NAME);
    const late = deps({ add: [classifyAddAnswer({ added: false, reason: "no" }), { kind: "added", row: ROW }] });
    await sendPass(outbox, late.d);
    clock = new Date(clock.getTime() + 6 * 86_400_000 + 1);
    expect((await sendPass(outbox, late.d, { retryRefused: true }))[0].result).toBe("sent");
    expect(late.calls.upload).toHaveLength(2);
  });

  it("a declined proposal or a refusal keeps the clip and is not retried until --retry", async () => {
    writeClip(outbox, NAME);
    const { d, calls } = deps({ add: [{ kind: "proposed", proposalId: "p-1" }, { kind: "added", row: ROW }], proposal: ["rejected"] });
    await sendPass(outbox, d);
    expect((await sendPass(outbox, d))[0]).toMatchObject({ result: "refused", reason: expect.stringMatching(/declined/) });
    expect((await sendPass(outbox, d))[0].result).toBe("refused");
    expect(exists(NAME)).toBe(true);
    expect(calls.add).toHaveLength(1);
    // --retry: the door again, with the pod file it has.
    expect((await sendPass(outbox, d, { retryRefused: true }))[0].result).toBe("sent");
    expect(calls.upload).toHaveLength(1);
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

  it("an earlier sender's `copied` state (rsync to _incoming) is sent again through the pod", async () => {
    writeClip(outbox, NAME);
    fs.writeFileSync(path.join(outbox, `${NAME}.send.json`), JSON.stringify({ name: NAME, stage: "copied", attempts: 0, sha256: "a".repeat(64), updatedAt: clock.toISOString() }));
    const { d, calls } = deps({ add: [{ kind: "added", row: ROW }] });
    expect((await sendPass(outbox, d))[0].result).toBe("sent");
    expect(calls.upload).toEqual([NAME]);
  });

  it("one clip's failure does not stop the next", async () => {
    writeClip(outbox, "20261203T170000Z_mail_macbook");
    writeClip(outbox, "20261203T171000Z_mail_macbook");
    const { d } = deps({ add: [new Error("HTTP 500"), { kind: "added", row: ROW }] });
    const results = await sendPass(outbox, d);
    expect(results.map((r) => r.result)).toEqual(["retry", "sent"]);
  });
});

describe("what the sender reads", () => {
  it("only names the recorder writes: no dots, no slashes, no shell characters", () => {
    expect(isSafeClipName(NAME)).toBe(true);
    for (const bad of ["../etc", "a b", "a;rm", "x.y", "-rf", "", "a/b", "$(id)", "a`b`"]) expect(isSafeClipName(bad)).toBe(false);
  });

  it("an unsafe or unreadable clip is skipped: never uploaded, never deleted", async () => {
    fs.writeFileSync(path.join(outbox, "bad name.mp4"), "v");
    fs.writeFileSync(path.join(outbox, "bad name.json"), "{}");
    fs.writeFileSync(path.join(outbox, `${NAME}.mp4`), "v");
    fs.writeFileSync(path.join(outbox, `${NAME}.json`), "{ broken");
    const { d, calls } = deps();
    const results = await sendPass(outbox, d);
    expect(results.map((r) => r.result).sort()).toEqual(["skipped", "skipped"]);
    expect(calls.upload).toEqual([]);
    expect(fs.existsSync(path.join(outbox, "bad name.mp4"))).toBe(true);
    expect(exists(NAME)).toBe(true);
  });

  it("a video that is a link (or not a regular file) is never sent: skipped, said why, the link and its target kept", async () => {
    const target = path.join(root, "elsewhere.mp4");
    fs.writeFileSync(target, "private");
    fs.symlinkSync(target, path.join(outbox, `${NAME}.mp4`));
    fs.writeFileSync(path.join(outbox, `${NAME}.json`), JSON.stringify(sidecar(NAME)));
    const { d, calls } = deps();
    const results = await sendPass(outbox, d);
    expect(results).toEqual([{ name: NAME, result: "skipped", reason: expect.stringMatching(/not a regular file/) }]);
    expect(calls.upload).toEqual([]);
    expect(fs.readFileSync(target, "utf8")).toBe("private");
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
