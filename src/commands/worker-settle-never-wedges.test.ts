/**
 * A run's end whose report cannot be built never wedges the worker (review of
 * #175). An end report that threw BEFORE the settle's try left the session in
 * `settling` and its end owed: after a restart every tick rethrew before it
 * read what was handed, so the worker never took work again. Here the reason's
 * encoder always throws: the end is a failed try (retried, then given up), and
 * every tick still reads and launches what it is handed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpCallClient } from "../lib/mcp-call.js";
import { createWorker } from "./worker.js";
import type { WorkerEngine } from "./worker-engine.js";

vi.mock("../lib/conversation-headers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/conversation-headers.js")>()),
  encodeRunReason: () => {
    throw new URIError("URI malformed");
  },
}));

const S1 = "dddddddd-0000-4000-8000-000000000001";
const S2 = "dddddddd-0000-4000-8000-000000000002";

describe("an end report that throws never wedges the worker", () => {
  let home: string;
  let oldHome: string | undefined;
  let root: string;
  const workers: Array<{ stop(): void }> = [];
  beforeEach(() => {
    oldHome = process.env.HOME;
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wwedge-home-")));
    process.env.HOME = home;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wwedge-root-")));
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    for (const w of workers.splice(0)) w.stop();
  });

  it("the end is owed, and after a restart the next tick still reads and launches what it is handed", async () => {
    let handed = [S1];
    const mcp: McpCallClient = {
      async call(tool) {
        if (tool === "synap_orient") {
          const items = handed.map((id) => ({ id, goal: "g" }));
          return { isError: false, text: JSON.stringify({ startHere: { handedToYou: { count: items.length, countIsLowerBound: false, items } } }) };
        }
        if (tool === "synap_get_session") {
          return { isError: false, text: JSON.stringify({ session: { id: S1, goal: "g", channelId: "room-1", work: "code" }, outcomes: { status: "ok", outcomes: [] } }) };
        }
        if (tool === "synap_get_thread_context") return { isError: false, text: JSON.stringify({ messages: [] }) };
        return { isError: false, text: "{}" };
      },
    };
    const prog = path.join(root, "fake-codex.sh");
    fs.writeFileSync(prog, "#!/bin/sh\nprintf 'WORKER-RESULT: blocked | a reason the encoder cannot carry\\n'\n", { mode: 0o755 });
    const engine = {
      kind: "program",
      template: "codex",
      program: "fake-codex.sh",
      programPath: prog,
      wake: { program: "fake-codex.sh", args: ["exec", "{prompt}"], params: {}, envStrip: [] },
    } as unknown as WorkerEngine;
    const start = () => {
      const w = createWorker(
        { agent: "wedge-test", cwd: root, engine, protocols: "code" },
        {
          mcp,
          podUrl: "https://pod.example",
          apiKey: "k",
          selfAgentId: "self",
          claim: async () => ({ kind: "claimed", epoch: 1 }),
          githubPass: () => ({ get: async () => "ghs_app" }),
          say: () => {},
        }
      );
      workers.push(w);
      return w;
    };

    const first = start();
    await first.tick();
    await expect(first.waitForChildren()).resolves.toBeUndefined();
    first.stop();
    const stateFile = path.join(home, ".synap", "worker", "wedge-test", "state.json");
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { runs: Record<string, { unsettled?: { attempts: number } }> };
    // The end is still owed: its failed try is counted, never lost.
    expect(saved.runs[S1]?.unsettled?.attempts).toBeGreaterThanOrEqual(1);

    // A restart: the owed end is retried first, fails again, and the tick goes on to the work it is handed.
    handed = [S2];
    const second = start();
    await expect(second.tick()).resolves.toMatchObject({ handed: 1, launched: 1 });
    await second.waitForChildren();
    expect(fs.existsSync(path.join(home, ".synap", "worker", "wedge-test", `mcp-${S2}.json`))).toBe(true);
  }, 30_000);
});
