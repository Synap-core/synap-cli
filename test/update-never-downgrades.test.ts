/**
 * `synap update` never installs an older synap than the one it updates
 * (finding b26a6b7a: on a computer running 1.13.2-next with the run claim,
 * `npm install -g @synap-core/cli@latest` put 1.13.1 back and restarted on
 * it). The version comes from npm's dist-tags: the higher of `latest` and,
 * on the `next` channel (a prerelease), `next`; nothing newer: nothing is
 * installed and nothing restarts. The automatic update and pod admin's
 * "Update now" (`cli_update`) run the same path.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compareVersions, isPrerelease } from "../src/lib/cli-version.js";
import { CLI_PACKAGE, planUpdate, runUpdate, type UpdateDeps } from "../src/commands/update.js";
import { liveCliUpdate, WAKER_LABEL } from "../src/commands/waker.js";
import { plistPathFor, type ServiceDeps } from "../src/commands/worker-service.js";
import { runJob, type RunnerDeps } from "../src/lib/host/lease.js";
import { CLI_UPDATE_JOB_KIND, type LeasedCliUpdateJob } from "../src/lib/host/wire.js";

const NEXT_HERE = "1.13.2-next.3";
const NEXT_NEWER = "1.13.2-next.5";
const LATEST_OLDER = "1.13.1";

describe("compareVersions: semver precedence, prerelease included", () => {
  it("orders releases and prereleases", () => {
    expect(compareVersions(NEXT_HERE, LATEST_OLDER)).toBeGreaterThan(0);
    expect(compareVersions(LATEST_OLDER, NEXT_HERE)).toBeLessThan(0);
    expect(compareVersions("1.13.2", "1.13.2-next.9")).toBeGreaterThan(0);
    expect(compareVersions("1.13.2-next.10", "1.13.2-next.9")).toBeGreaterThan(0);
    expect(compareVersions("1.13.2-next.9", "1.13.2-next.9.1")).toBeLessThan(0);
    expect(compareVersions("1.13.2-1", "1.13.2-next")).toBeLessThan(0);
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("v1.13.1+build.4", "1.13.1")).toBe(0);
    expect(compareVersions("latest", "1.13.1")).toBeNull();
    expect(isPrerelease(NEXT_HERE)).toBe(true);
    expect(isPrerelease(LATEST_OLDER)).toBe(false);
  });
});

describe("planUpdate: which version, and the line that says why", () => {
  it("on next, latest older: next when it is newer, said; the same next: already the newest", () => {
    const stay = planUpdate({ current: NEXT_HERE, tags: { latest: LATEST_OLDER, next: NEXT_NEWER } });
    expect(stay).toEqual({ action: "install", version: NEXT_NEWER, line: `${NEXT_NEWER} is newer than latest ${LATEST_OLDER}: staying on next.` });
    const same = planUpdate({ current: NEXT_NEWER, tags: { latest: LATEST_OLDER, next: NEXT_NEWER } });
    expect(same.action).toBe("current");
    expect(same.line).toBe(`Already on the newest: ${NEXT_NEWER} (latest is ${LATEST_OLDER}, next is ${NEXT_NEWER}). Nothing installed, nothing restarted.`);
  });

  it("never older than the version here, whatever npm's tags say", () => {
    expect(planUpdate({ current: NEXT_NEWER, tags: { latest: LATEST_OLDER } }).action).toBe("current");
    expect(planUpdate({ current: NEXT_NEWER, tags: { latest: LATEST_OLDER, next: NEXT_HERE } }).action).toBe("current");
    expect(planUpdate({ current: "1.14.0", tags: { latest: LATEST_OLDER } }).action).toBe("current");
  });

  it("on next, once latest passes it: latest", () => {
    expect(planUpdate({ current: NEXT_NEWER, tags: { latest: "1.13.2", next: NEXT_NEWER } })).toEqual({
      action: "install",
      version: "1.13.2",
      line: `latest 1.13.2 has passed ${NEXT_NEWER}: moving to latest.`,
    });
  });

  it("a stable synap stays on latest (next is never chosen for it); on latest already: nothing", () => {
    expect(planUpdate({ current: "1.13.0", tags: { latest: LATEST_OLDER, next: NEXT_NEWER } })).toMatchObject({ action: "install", version: LATEST_OLDER });
    expect(planUpdate({ current: LATEST_OLDER, tags: { latest: LATEST_OLDER, next: NEXT_NEWER } }).action).toBe("current");
  });

  it("the version here cannot be read: nothing installed without a channel (latest could be older), said; --channel installs that channel", () => {
    expect(planUpdate({ current: null, tags: { latest: LATEST_OLDER, next: NEXT_NEWER } })).toEqual({
      action: "refuse",
      line: "Nothing was updated: cannot tell which version is here: run `synap update --channel latest`.",
    });
    expect(planUpdate({ current: "not-a-version", tags: { latest: LATEST_OLDER } }).action).toBe("refuse");
    expect(planUpdate({ current: null, channel: "latest", tags: { latest: LATEST_OLDER } })).toMatchObject({ action: "install", version: LATEST_OLDER });
  });

  it("--channel: that channel; older than here only with --allow-downgrade, said plainly", () => {
    expect(planUpdate({ current: "1.13.0", channel: "next", tags: { latest: LATEST_OLDER, next: NEXT_NEWER } })).toMatchObject({ action: "install", version: NEXT_NEWER });
    const refused = planUpdate({ current: NEXT_HERE, channel: "latest", tags: { latest: LATEST_OLDER, next: NEXT_NEWER } });
    expect(refused.action).toBe("refuse");
    expect(refused.line).toContain("synap update --channel latest --allow-downgrade");
    expect(planUpdate({ current: NEXT_HERE, channel: "latest", allowDowngrade: true, tags: { latest: LATEST_OLDER } })).toEqual({
      action: "install",
      version: LATEST_OLDER,
      line: `Going back from ${NEXT_HERE} to the older latest version ${LATEST_OLDER}, as asked (--allow-downgrade).`,
    });
    expect(planUpdate({ current: "1.13.0", channel: "next", tags: { latest: LATEST_OLDER } }).action).toBe("refuse");
  });
});

/** A Mac whose waker service is installed and running; `calls`: what launchctl was asked. */
function mac() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "update-nodown-"));
  fs.mkdirSync(path.dirname(plistPathFor(home, WAKER_LABEL)), { recursive: true });
  fs.writeFileSync(plistPathFor(home, WAKER_LABEL), "<plist/>");
  const calls: string[] = [];
  const service: ServiceDeps = {
    home,
    uid: 501,
    platform: "darwin",
    launchctl: async (args) => (calls.push(args.join(" ")), args[0] === "print" ? { code: 0, stdout: "state = running\n", stderr: "" } : { code: 0, stdout: "", stderr: "" }),
  };
  return { service, calls };
}

function update(o: { before: string | null; after?: string | null; tags?: UpdateDeps["distTags"] } & Partial<UpdateDeps>) {
  const m = mac();
  const order: string[] = [];
  const said: string[] = [];
  const { before, after, tags, ...over } = o;
  const done = runUpdate({
    synapPath: "/usr/local/lib/node_modules/@synap-core/cli/dist/index.js",
    service: m.service,
    npm: async (args) => (order.push(`npm ${args.join(" ")}`), 0),
    distTags: tags ?? (async () => ({ latest: LATEST_OLDER, next: NEXT_NEWER })),
    refreshWaker: async () => (order.push("refresh"), 0),
    installedVersion: async () => (order.some((l) => l.startsWith("npm")) ? (after === undefined ? NEXT_NEWER : after) : before),
    say: (l) => said.push(l),
    warn: (l) => said.push(`warn: ${l}`),
    ...over,
  });
  return { done, order, said, calls: m.calls };
}

describe("runUpdate never installs an older synap", () => {
  it("the founder's Mac: on 1.13.2-next, latest 1.13.1, next the same: nothing installed, nothing restarted, said", async () => {
    let current: string | null | undefined;
    const u = update({ before: NEXT_NEWER, onCurrent: async (v) => void (current = v) });
    expect(await u.done).toBe(0);
    expect(u.order).toEqual([]);
    expect(u.calls.some((c) => c.startsWith("kickstart"))).toBe(false);
    expect(u.said.join("\n")).toContain(`Already on the newest: ${NEXT_NEWER} (latest is ${LATEST_OLDER}`);
    expect(current).toBe(NEXT_NEWER);
  });

  it("on 1.13.2-next, a newer next: that next exactly (never @latest), then the restart", async () => {
    const u = update({ before: NEXT_HERE });
    expect(await u.done).toBe(0);
    expect(u.order).toEqual([`npm install -g ${CLI_PACKAGE}@${NEXT_NEWER}`, "refresh"]);
    expect(u.said.join("\n")).toContain(`${NEXT_NEWER} is newer than latest ${LATEST_OLDER}: staying on next.`);
    expect(u.calls).toContain(`kickstart -k gui/501/${WAKER_LABEL}`);
  });

  it("says, and hands on, the version npm actually installed; the version asked for when it cannot be read back", async () => {
    const got: Array<string | null> = [];
    const read = update({ before: NEXT_HERE, after: NEXT_NEWER, onInstalled: async (v) => void got.push(v) });
    expect(await read.done).toBe(0);
    expect(read.said).toContain(`Installed synap ${NEXT_NEWER}.`);
    const unread = update({ before: NEXT_HERE, after: null, onInstalled: async (v) => void got.push(v) });
    expect(await unread.done).toBe(0);
    expect(got).toEqual([NEXT_NEWER, NEXT_NEWER]);
  });

  it("the version here cannot be read: this synap's own version when it is the one updated; else nothing installed, exit 1", async () => {
    const own = update({ before: null, ownVersion: NEXT_NEWER });
    expect(await own.done).toBe(0);
    expect(own.order).toEqual([]);
    expect(own.said.join("\n")).toContain(`Already on the newest: ${NEXT_NEWER}`);
    const unread = update({ before: null });
    expect(await unread.done).toBe(1);
    expect(unread.order).toEqual([]);
    expect(unread.calls).toEqual([]);
    expect(unread.said).toContain("warn: Nothing was updated: cannot tell which version is here: run `synap update --channel latest`.");
  });

  it("npm installed another version than the one asked: said as a warning", async () => {
    const u = update({ before: NEXT_HERE, after: "1.13.2-next.4" });
    expect(await u.done).toBe(0);
    expect(u.said).toContain(`warn: npm installed synap 1.13.2-next.4, not ${NEXT_NEWER} as asked.`);
    const same = update({ before: NEXT_HERE, after: NEXT_NEWER });
    expect(await same.done).toBe(0);
    expect(same.said.join("\n")).not.toContain("as asked.");
  });

  it("beforeInstall runs only when the plan is to install, before npm; false: nothing installed or restarted, exit 1", async () => {
    let asked = 0;
    const current = update({ before: NEXT_NEWER, beforeInstall: async () => (asked++, true) });
    expect(await current.done).toBe(0);
    expect(asked).toBe(0);
    const seen: string[] = [];
    const go = update({ before: NEXT_HERE, beforeInstall: async (plan) => (seen.push(`before ${plan.version}, npm not yet: ${go.order.length === 0}`), true) });
    expect(await go.done).toBe(0);
    expect(seen).toEqual([`before ${NEXT_NEWER}, npm not yet: true`]);
    expect(go.order[0]).toBe(`npm install -g ${CLI_PACKAGE}@${NEXT_NEWER}`);
    const held = update({ before: NEXT_HERE, beforeInstall: async () => false });
    expect(await held.done).toBe(1);
    expect(held.order).toEqual([]);
    expect(held.calls).toEqual([]);
  });

  it("npm's dist-tags cannot be read: nothing installed, nothing restarted, exit 1", async () => {
    const u = update({
      before: NEXT_HERE,
      tags: async () => {
        throw new Error("ENOTFOUND registry.npmjs.org");
      },
    });
    expect(await u.done).toBe(1);
    expect(u.order).toEqual([]);
    expect(u.calls).toEqual([]);
    expect(u.said.join("\n")).toContain("Nothing was updated: which versions of synap npm has could not be read (ENOTFOUND registry.npmjs.org).");
  });

  it("--channel latest from next: refused without --allow-downgrade; with it, the older version, said", async () => {
    const refused = update({ before: NEXT_HERE, channel: "latest" });
    expect(await refused.done).toBe(1);
    expect(refused.order).toEqual([]);
    const back = update({ before: NEXT_HERE, after: LATEST_OLDER, channel: "latest", allowDowngrade: true });
    expect(await back.done).toBe(0);
    expect(back.order[0]).toBe(`npm install -g ${CLI_PACKAGE}@${LATEST_OLDER}`);
    expect(back.said.join("\n")).toContain(`Going back from ${NEXT_HERE} to the older latest version ${LATEST_OLDER}`);
  });
});

describe("pod admin's Update now when nothing newer exists", () => {
  const job: LeasedCliUpdateJob = {
    id: "j-1",
    kind: CLI_UPDATE_JOB_KIND,
    leaseId: "l-1",
    leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    heartbeatIntervalSeconds: 60,
    attempt: 1,
    queuedAt: new Date().toISOString(),
    installation: null,
    spec: {},
    parameters: {},
  };

  it("is finished done with the update's line and the version here, not failed", async () => {
    const order: string[] = [];
    const outputs: unknown[] = [];
    const hub = {
      lease: async () => null,
      heartbeat: async () => ({ leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), stopRequested: false }),
      finish: async (_j: unknown, body: { status: string; steps?: Array<{ detail?: string }>; output?: unknown }) => (
        order.push(`finish ${body.status}: ${body.steps?.[0]?.detail}`), outputs.push(body.output), {}
      ),
      report: async () => ({}),
      upload: async () => ({}),
    };
    const line = `Already on the newest: ${NEXT_NEWER} (latest is ${LATEST_OLDER}, next is ${NEXT_NEWER}). Nothing installed, nothing restarted.`;
    const cliUpdate = liveCliUpdate(() => {}, {
      liveRuns: () => ({ runs: [], unreadable: [] }),
      sleep: async () => {},
      // The real update's doors say "current" through the hook the job hands it.
      update: async (_installed, _warn, onCurrent) => {
        await onCurrent?.(NEXT_NEWER, line);
        return 0;
      },
    });
    const body = await runJob(job, { hub, log: () => {}, cliUpdate } as unknown as RunnerDeps);
    expect(body?.status).toBe("done");
    expect(order).toEqual([`finish done: ${line}`]);
    expect(outputs).toEqual([{ installed: NEXT_NEWER }]);
  });

  /** The job over the real `runUpdate` (fake doors); `log`: what happened, in order. */
  function jobOverRealUpdate(o: { before: string; liveRuns: () => { runs: string[]; unreadable: string[] } }) {
    const log: string[] = [];
    const hub = {
      lease: async () => null,
      heartbeat: async () => ({ leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), stopRequested: false }),
      finish: async (_j: unknown, body: { status: string; steps?: Array<{ detail?: string }> }) => (log.push(`finish ${body.status}: ${body.steps?.[0]?.detail}`), {}),
      report: async () => ({}),
      upload: async () => ({}),
    };
    const cliUpdate = liveCliUpdate(() => {}, {
      liveRuns: () => (log.push("look"), o.liveRuns()),
      sleep: async () => {},
      update: (onInstalled, warn, onCurrent, beforeInstall) =>
        update({
          before: o.before,
          distTags: async () => (log.push("tags"), { latest: LATEST_OLDER, next: NEXT_NEWER }),
          npm: async () => (log.push("npm"), 0),
          installedVersion: async () => (log.includes("npm") ? NEXT_NEWER : o.before),
          onInstalled,
          warn,
          ...(onCurrent ? { onCurrent } : {}),
          ...(beforeInstall ? { beforeInstall } : {}),
        }).done,
    });
    return { log, run: () => runJob(job, { hub, log: () => {}, cliUpdate } as unknown as RunnerDeps) };
  }

  it("on a busy computer with nothing newer: done at once, the running work never waited for", async () => {
    const j = jobOverRealUpdate({ before: NEXT_NEWER, liveRuns: () => ({ runs: ["a/s1"], unreadable: [] }) });
    const body = await j.run();
    expect(body?.status).toBe("done");
    expect(j.log).toEqual(["tags", `finish done: Already on the newest: ${NEXT_NEWER} (latest is ${LATEST_OLDER}, next is ${NEXT_NEWER}). Nothing installed, nothing restarted.`]);
  });

  it("on a busy computer with something newer: plans first, then waits for the work, then installs", async () => {
    let busy = 2;
    const j = jobOverRealUpdate({ before: NEXT_HERE, liveRuns: () => ({ runs: busy-- > 0 ? ["a/s1"] : [], unreadable: [] }) });
    const body = await j.run();
    expect(body?.status).toBe("done");
    expect(j.log.slice(0, 5)).toEqual(["tags", "look", "look", "look", "npm"]);
  });
});
