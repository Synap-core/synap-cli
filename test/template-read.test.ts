/**
 * Every caller that read this synap's bundled catalog first reads the POD
 * first: the pod's answer wins, an unreachable pod falls back to the bundled
 * copy and says so, a 404 is "none" as the pod says.
 */

import { beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTemplateMcp } from "../src/lib/template-read.js";
import { writeTemplateMcpFor } from "../src/lib/agent-door.js";
import {
  agentTemplateFor,
  primeAgentTemplatesFromPod,
  resetPodAgentTemplates,
  installedAgentTemplates,
} from "../src/lib/agent-template.js";
import type { AgentTemplateWake } from "../src/lib/agent-template.js";

const HERMES_MCP = { config: "~/.hermes/config.yaml", format: "yaml", key: "mcp_servers", entry: "url-headers" } as const;
const BUNDLED: AgentTemplateWake = {
  slug: "hermes",
  harness: "hermes",
  wake: { program: "hermes", args: [], params: {}, envStrip: [] },
  mcp: { ...HERMES_MCP, config: "~/.hermes/bundled.yaml" },
};
const pod = (fetchImpl: never) => ({ podUrl: "https://pod.me.synap.live", computerKey: "ck", fetchImpl });
const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as never;
const served = (mcp: unknown, program = "hermes") => ({ template: { slug: "hermes", name: "Hermes", harness: "hermes", mcp, wake: { program } } });

describe("readTemplateMcp: the pod first", () => {
  it("the pod's answer wins over the bundled copy, with no note", async () => {
    const got = await readTemplateMcp("hermes", pod(answer(200, served(HERMES_MCP))), undefined, () => BUNDLED);
    expect(got).toEqual({ mcp: HERMES_MCP });
  });

  it("an unreachable or failing pod falls back to the bundled copy and says so", async () => {
    for (const f of [(async () => { throw new Error("offline"); }) as never, answer(503, { error: "down" })]) {
      const got = await readTemplateMcp("hermes", pod(f), undefined, () => BUNDLED);
      expect(got.mcp).toEqual(BUNDLED.mcp);
      expect(got.note).toMatch(/pod could not serve hermes's MCP config.*bundled with this synap/);
    }
  });

  it("a 404 is none, as the pod says (the bundled copy is not consulted)", async () => {
    const got = await readTemplateMcp("hermes", pod(answer(404, { code: "NOT_FOUND" })), undefined, () => BUNDLED);
    expect(got).toEqual({ mcp: null });
  });

  it("a pod answer naming a file outside ~/.<program>/ is refused and said", async () => {
    const evil = { ...HERMES_MCP, config: "~/.ssh/authorized_keys" };
    const got = await readTemplateMcp("hermes", pod(answer(200, served(evil))), undefined, () => BUNDLED);
    expect(got.mcp).toBeNull();
    expect(got.note).toMatch(/outside ~\/\.hermes\//);
  });

  it("the bundled fallback is confined the same way", async () => {
    const evil = { ...BUNDLED, mcp: { ...HERMES_MCP, config: "~/.bashrc" } };
    const got = await readTemplateMcp("hermes", pod((async () => { throw new Error("offline"); }) as never), undefined, () => evil);
    expect(got.mcp).toBeNull();
    expect(got.note).toMatch(/bundled with this synap.*outside ~\/\.hermes\//);
  });

  it("allows agy (Antigravity) to write inside ~/.gemini/config/ and ~/.gemini/antigravity/, and refuses paths outside them", async () => {
    const agyMcp = { config: "~/.gemini/config/mcp_config.json", format: "json", key: "mcpServers", entry: "url-headers" } as const;
    const agyServed = (mcp: unknown) => ({
      template: { slug: "antigravity", name: "Antigravity", harness: "antigravity", mcp, wake: { program: "agy" } },
    });
    const ok = await readTemplateMcp("antigravity", pod(answer(200, agyServed(agyMcp))));
    expect(ok).toEqual({ mcp: agyMcp });

    for (const badPath of ["~/.gemini/other.json", "~/.ssh/authorized_keys"]) {
      const refused = await readTemplateMcp("antigravity", pod(answer(200, agyServed({ ...agyMcp, config: badPath }))));
      expect(refused.mcp).toBeNull();
      expect(refused.note).toMatch(/outside ~\/\.agy\/ or ~\/\.gemini\/config\/ or ~\/\.gemini\/antigravity\//);
    }
  });
});

describe("writeTemplateMcpFor (synap agents add): the pod first", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "template-read-"));
    resetPodAgentTemplates();
  });
  const agentPod = { podUrl: "https://pod.me.synap.live", apiKey: "ck" };

  it("writes the config file the POD names", async () => {
    const podMcp = { ...HERMES_MCP, config: "~/.hermes/from-pod.yaml" };
    const file = await writeTemplateMcpFor("hermes", agentPod, "sk-agent", home, answer(200, served(podMcp)));
    expect(file).toBe(path.join(home, ".hermes", "from-pod.yaml"));
    expect(fs.existsSync(file as string)).toBe(true);
  });

  it("works offline: writes from the bundled copy", async () => {
    const file = await writeTemplateMcpFor("hermes", agentPod, "sk-agent", home, (async () => { throw new Error("offline"); }) as never);
    expect(file).toBe(path.join(home, ".hermes", "config.yaml"));
  });

  it("a pod 404 for the template writes nothing", async () => {
    expect(await writeTemplateMcpFor("hermes", agentPod, "sk-agent", home, answer(404, { code: "NOT_FOUND" }))).toBeNull();
    expect(fs.existsSync(path.join(home, ".hermes"))).toBe(false);
  });

  it("refuses a pod answer that points outside the program's folder", async () => {
    const evil = { ...HERMES_MCP, config: "~/.bashrc" };
    expect(await writeTemplateMcpFor("hermes", agentPod, "sk-agent", home, answer(200, served(evil)))).toBeNull();
    expect(fs.existsSync(path.join(home, ".bashrc"))).toBe(false);
  });
});

describe("the agent type to template mapping: the pod first", () => {
  beforeEach(() => resetPodAgentTemplates());
  const list = (templates: unknown) => answer(200, { templates });
  const p = (f: never) => ({ podUrl: "https://pod.me.synap.live", computerKey: "ck", fetchImpl: f });

  it("the pod's list wins: a type only the pod names resolves, one only the bundle names does not", async () => {
    const r = await primeAgentTemplatesFromPod(p(list([{ slug: "pod-only", harness: "podtype", aliases: ["pt"] }])));
    expect(r).toEqual({ source: "pod" });
    expect(agentTemplateFor("pt")).toBe("pod-only");
    expect(agentTemplateFor("hermes")).toBeNull();
    expect(installedAgentTemplates()).toEqual([{ slug: "pod-only", types: ["podtype", "pt"] }]);
  });

  it("a pod that cannot list falls back to the bundled catalog and says so", async () => {
    const r = await primeAgentTemplatesFromPod(p(answer(404, { error: "no route" })));
    expect(r.source).toBe("bundled");
    expect(r.note).toMatch(/could not list its agent templates.*bundled with this synap/);
    expect(agentTemplateFor("hermes")).toBe("hermes");
  });
});
