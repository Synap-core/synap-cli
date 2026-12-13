import { describe, expect, it } from "vitest";
import { OWN_GROUP, signalGroup } from "../src/lib/process-group.js";

/**
 * `signalGroup(pid)` is `kill(-pid)`: with pid 1 that is `kill(-1)`, every
 * process this user may signal (a CI runner's own service included), never
 * one run's group. Driven with signal 0 (a probe that delivers nothing), so
 * the test is harmless even when the guard is missing.
 */
describe("signalGroup never signals everything", () => {
  it.skipIf(!OWN_GROUP)("pid 1, 0 or negative: refused, nothing signalled", () => {
    const probe = 0 as unknown as NodeJS.Signals;
    expect(signalGroup(1, probe)).toBe(false);
    expect(signalGroup(0, probe)).toBe(false);
    expect(signalGroup(-5, probe)).toBe(false);
  });
});
