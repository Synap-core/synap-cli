/**
 * An agent's duty, CLI side (founder decisions of 30 Nov 2026, pod proposal
 * 76e083c6): `--as` names a duty of the pod's catalog by slug or by name,
 * never free text; anything else is refused before a request is sent, with
 * the pod's list and the way to add one. A pod older than the catalog lists
 * none: the value goes as before and that pod decides.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  dutyListLines,
  findDuty,
  resolveDutyJob,
  unknownDutyLine,
  type PodDuty,
} from "../src/lib/agent-duties.js";
import { addRoleAgent } from "../src/lib/role-agent.js";
import type { AgentProfile } from "../src/lib/agents-config.js";

const DUTIES: PodDuty[] = [
  {
    slug: "reviewer",
    label: "Reviewer",
    sentence: "Reads others’ work and says what must change; never ships.",
    skills: ["system/synap/reading", "system/synap/asks"],
    writeMode: "ask-first",
    worker: true,
    source: "official",
  },
  {
    slug: "crm-worker",
    label: "CRM keeper",
    sentence: "Keeps people, companies and deals in your pod up to date.",
    skills: ["system/synap/crm"],
    writeMode: "ask-first",
    worker: true,
    source: "official",
  },
  {
    slug: "dev-worker",
    label: "Dev worker",
    sentence: null,
    skills: [],
    writeMode: null,
    worker: false,
    source: "pod",
  },
];

describe("finding a duty", () => {
  it("by slug, by name in any case, or by name written as a slug", () => {
    expect(findDuty("reviewer", DUTIES)?.slug).toBe("reviewer");
    expect(findDuty("CRM keeper", DUTIES)?.slug).toBe("crm-worker");
    expect(findDuty("crm-keeper", DUTIES)?.slug).toBe("crm-worker");
    expect(findDuty("dev worker", DUTIES)?.slug).toBe("dev-worker");
  });

  it("never a near miss", () => {
    expect(findDuty("review", DUTIES)).toBeNull();
    expect(findDuty("Agent sessions", DUTIES)).toBeNull();
  });
});

describe("--as against the pod's duties", () => {
  it("a name becomes the duty's slug and name", () => {
    expect(resolveDutyJob({ role: "crm-keeper", roleLabel: "CRM keeper" }, DUTIES)).toMatchObject({
      ok: true,
      job: { role: "crm-worker", roleLabel: "CRM keeper" },
    });
    expect(resolveDutyJob({ role: "reviewer" }, DUTIES)).toMatchObject({
      ok: true,
      job: { role: "reviewer", roleLabel: "Reviewer" },
    });
  });

  it("anything else is refused with the list and how to add one", () => {
    const out = resolveDutyJob({ role: "agent-sessions", roleLabel: "Agent sessions" }, DUTIES);
    expect(out.ok).toBe(false);
    const error = out.ok ? "" : out.error;
    expect(error).toBe(unknownDutyLine("Agent sessions", DUTIES));
    expect(error).toContain('"Agent sessions" is not a duty on this pod');
    expect(error).toContain("crm-worker (CRM keeper)");
    expect(error).toContain('synap agents duties add "<name>"');
  });

  it("lists General first, then each duty with its sentence and effects", () => {
    const lines = dutyListLines(DUTIES);
    expect(lines[0]).toContain("General");
    expect(lines[1]).toBe(
      "reviewer  Reviewer — Reads others’ work and says what must change; never ships.  [loads 2 skills · asks first · runs as a worker]"
    );
    expect(lines[3]).toBe("dev-worker  Dev worker — no sentence yet  [this pod's]");
  });
});

describe("agents add claude-code --as \"CRM keeper\"", () => {
  const saved: Array<[string, AgentProfile]> = [];
  const save = (n: string, p: AgentProfile) => void saved.push([n, p]);
  beforeEach(() => void (saved.length = 0));

  const provision = vi.fn(async () => ({
    hubApiKey: "k",
    agentUserId: "agent-crm",
    keyId: "key-1",
  }));

  it("asks for the duty's slug and saves the agent under it", async () => {
    provision.mockClear();
    const out = await addRoleAgent(
      { podUrl: "http://pod.test", computerKey: "computer-key" },
      "claude-code",
      { role: "crm-keeper", roleLabel: "CRM keeper" },
      {},
      {
        feature: async () => "yes",
        oneAgent: async () => "no",
        duties: async () => DUTIES,
        provision: provision as never,
        instanceId: (s) => `m-${s}`,
        save,
      }
    );
    expect(out).toMatchObject({ ok: true, name: "crm-worker", job: { role: "crm-worker", roleLabel: "CRM keeper" } });
    expect(provision).toHaveBeenCalledWith(
      "http://pod.test",
      "computer-key",
      "claude-code",
      expect.objectContaining({ job: { role: "crm-worker", roleLabel: "CRM keeper" }, surfaceName: "claude-code:crm-worker" })
    );
    expect(saved.map(([n]) => n)).toEqual(["crm-worker"]);
  });

  it("a duty the pod does not list is refused, and nothing is asked", async () => {
    provision.mockClear();
    const out = await addRoleAgent(
      { podUrl: "http://pod.test", computerKey: "computer-key" },
      "claude-code",
      { role: "agent-sessions", roleLabel: "Agent sessions" },
      {},
      { feature: async () => "yes",
        oneAgent: async () => "no", duties: async () => DUTIES, provision: provision as never, save }
    );
    expect(out).toMatchObject({ ok: false });
    expect(provision).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("a pod without a catalog decides itself: the value goes as before", async () => {
    provision.mockClear();
    const out = await addRoleAgent(
      { podUrl: "http://pod.test", computerKey: "computer-key" },
      "claude-code",
      { role: "agent-sessions", roleLabel: "Agent sessions" },
      {},
      {
        feature: async () => "yes",
        oneAgent: async () => "no",
        duties: async () => null,
        provision: provision as never,
        instanceId: (s) => `m-${s}`,
        save,
      }
    );
    expect(out).toMatchObject({ ok: true, name: "agent-sessions" });
  });
});
