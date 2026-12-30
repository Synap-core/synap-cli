/**
 * `synap session reopen`: the person's own conversation, back in this terminal,
 * by the recipe of its agent template (`lib/reopen.ts` holds the rules).
 *
 * Two steps for a program that asks for the person: `--json` says what would run
 * and its fingerprint; then the same command with `--expect <fingerprint>`, in a
 * terminal, accepts exactly that and runs it.
 */

import { spawn } from "node:child_process";
import os from "node:os";
import { planReopen, recordReopen, ReopenRefused, shownCommand, type ReopenPlan } from "../lib/reopen.js";
import type { ServedAgentTemplate } from "../lib/host/agent-add.js";

export interface ReopenOptions {
  harness: string;
  conversation: string;
  folder: string;
  json?: boolean;
  expect?: string;
}

/** The installed template of this program type, from the pod. No copy kept here answers: only the pod's says how to reopen. */
async function templateOf(harness: string): Promise<ServedAgentTemplate> {
  const { computerOfThisPod } = await import("./waker.js");
  const { fetchAgentTemplateList } = await import("../lib/host/agent-add.js");
  const { readTemplatePodFirst } = await import("../lib/template-read.js");
  let pod: { podUrl: string; computerKey: string; fetchImpl: typeof fetch };
  try {
    pod = { ...(await computerOfThisPod()), fetchImpl: fetch };
  } catch (err) {
    throw new ReopenRefused("not_connected", (err as Error).message);
  }
  const unread = (why: string) => new ReopenRefused("pod_unreadable", `Your pod could not say how to reopen it: ${why}`);
  const list = await fetchAgentTemplateList(pod).catch((err: Error) => {
    throw unread(err.message);
  });
  const slug = list.find((t) => t.harness === harness)?.slug ?? list.find((t) => t.aliases.includes(harness))?.slug;
  const got = slug ? await readTemplatePodFirst(pod, slug, () => null) : { source: "none" as const };
  if (got.source === "none") throw new ReopenRefused("no_template", `Your pod has no agent template for ${JSON.stringify(harness)}.`);
  if (got.source === "bundled") throw unread("it did not serve the agent template. Try again.");
  return got.template;
}

/** Run it here: this terminal is the program's, and its exit code is ours. */
function run({ argv, folder }: ReopenPlan): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd: folder, stdio: "inherit" });
    // Ctrl-C is the program's to handle: the terminal sends it to both.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    const done = () => process.off("SIGINT", ignore);
    child.on("error", (err) => (done(), reject(err)));
    child.on("close", (code, signal) => (done(), resolve(code ?? 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0))));
  });
}

export async function reopenCommand(opts: ReopenOptions): Promise<number> {
  const home = os.homedir();
  try {
    const { plan, want, recorded } = planReopen(await templateOf(opts.harness), opts, { home, searchPath: process.env.PATH });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, ...plan }, null, 2));
      return 0;
    }
    if (opts.expect !== undefined && opts.expect !== plan.fingerprint) {
      throw new ReopenRefused("changed", `This is not the command you were shown. It is now: ${plan.command} (${plan.fingerprint}). Nothing was run.`);
    }
    if (!plan.accepted && opts.expect === undefined) {
      if (plan.was) console.error(`Before, it was: ${plan.was}`);
      console.error(`In ${shownCommand([plan.folder])}, this runs:\n  ${plan.command}`);
      const asked = process.stdin.isTTY === true && process.stdout.isTTY === true;
      const { ok } = asked
        ? await (await import("prompts")).default({ type: "confirm", name: "ok", message: `Reopen ${plan.name} conversations this way on this computer?`, initial: false })
        : { ok: false };
      if (ok !== true) {
        throw new ReopenRefused("not_accepted", asked ? "Nothing was run." : `Nothing was run. To accept exactly this, add: --expect ${plan.fingerprint}`);
      }
    }
    if (recorded !== "same" || !plan.accepted) recordReopen(home, want);
    return await run(plan);
  } catch (err) {
    if (!(err instanceof ReopenRefused)) throw err;
    if (opts.json) console.log(JSON.stringify({ ok: false, refusal: err.refusal, line: err.message }, null, 2));
    else console.error(err.message);
    return 1;
  }
}
