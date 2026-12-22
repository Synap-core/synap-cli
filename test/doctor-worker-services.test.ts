import { describe, expect, it } from "vitest";
import { workerServicesCheck } from "../src/commands/doctor.js";

/** `synap doctor` reports a per-agent worker service still beside the waker (decision 99fec634, finding ac021115). */
describe("doctor: old worker services", () => {
  it("none: a pass", () => {
    expect(workerServicesCheck([])).toMatchObject({ ok: true });
  });

  it("one left: a failure naming it, and the one command that retires it", () => {
    const c = workerServicesCheck([{ label: "live.synap.worker-mac", agent: "claude-code" }]);
    expect(c.ok).toBe(false);
    expect(c.unknown).toBeUndefined();
    expect(c.detail).toContain("live.synap.worker-mac (agent claude-code) still runs beside the waker");
    expect(c.fix).toContain("synap waker install");
  });

  it("names both fixes, the switch first, without reading it (that read is the waker's poll and stamps its lease)", () => {
    const c = workerServicesCheck([{ label: "live.synap.worker-mac", agent: "claude-code" }]);
    expect(c.fix).toMatch(/^If "Wakes agents" is off for this computer in pod admin, turn it on first/);
    expect(c.fix).toContain("then run: synap waker install");
  });

  it("doctor never reads the wake list (no fetchWakeList, no computer key) for this check", async () => {
    const src = (await import("node:fs")).readFileSync(new URL("../src/commands/doctor.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/fetchWakeList|computerOfThisPod/);
  });

  it("unreadable: unknown, never a pass", () => {
    expect(workerServicesCheck({ error: "EACCES" })).toMatchObject({ ok: false, unknown: true });
  });
});
