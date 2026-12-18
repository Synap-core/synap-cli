/**
 * `resolveHubConfig` never sends one pod's key to another pod. With
 * SYNAP_POD_URL set and no SYNAP_HUB_API_KEY, step 3 (env pair) used to be
 * skipped silently and step 4 answered the saved ACTIVE pod and ITS key, so a
 * command named for pod X acted on pod Y (completes the `keys request` fix of
 * #181 in the shared function). The rule: the key saved for the named pod, else
 * the active pod when it IS the named one, else a refusal naming both hosts.
 * Real config.json on a throwaway HOME, real resolution.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHubConfig } from "../src/lib/hub-client.js";
import { resolveKeySource } from "../src/lib/key-source.js";

const ACTIVE = "https://antoinesrvt.synap.live";
const OTHER = "https://menteo-test.pod.synap.live";

function writeConfig(pods: Record<string, { podUrl: string; hubApiKey: string }>, activePod = "perso"): void {
  const dir = path.join(os.homedir(), ".synap");
  fs.mkdirSync(dir, { recursive: true });
  const full = Object.fromEntries(
    Object.entries(pods).map(([n, p]) => [n, { workspaceId: "", agentUserId: "", savedAt: "", ...p }])
  );
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ activePod, pods: full }));
}

const both = {
  perso: { podUrl: ACTIVE, hubApiKey: "key-active" },
  "menteo-test": { podUrl: OTHER, hubApiKey: "key-other" },
};

beforeEach(() => {
  fs.rmSync(path.join(os.homedir(), ".synap"), { recursive: true, force: true });
  vi.stubEnv("SYNAP_POD_URL", "");
  vi.stubEnv("SYNAP_HUB_API_KEY", "");
  vi.stubEnv("SYNAP_AGENT", "");
  vi.stubEnv("SYNAP_USER_ID", "");
  vi.stubEnv("SYNAP_WORKSPACE_ID", "");
  vi.stubEnv("SYNAP_PROJECT_ID", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("resolveHubConfig: SYNAP_POD_URL without SYNAP_HUB_API_KEY", () => {
  it("url-only matching a saved NON-active profile: that profile's key, not the active one's", async () => {
    writeConfig(both);
    vi.stubEnv("SYNAP_POD_URL", OTHER);
    const cfg = await resolveHubConfig();
    expect(cfg.podUrl).toBe(OTHER);
    expect(cfg.apiKey).toBe("key-other");
    expect(resolveKeySource()).toEqual({ source: "profile", detail: "menteo-test" });
  });

  it("url-only matching the ACTIVE pod: its key, as before", async () => {
    writeConfig(both);
    vi.stubEnv("SYNAP_POD_URL", ACTIVE);
    const cfg = await resolveHubConfig();
    expect(cfg).toMatchObject({ podUrl: ACTIVE, apiKey: "key-active" });
  });

  it("url-only matching nothing: throws naming both hosts, never the active key", async () => {
    writeConfig({ perso: both.perso });
    vi.stubEnv("SYNAP_POD_URL", OTHER);
    const err = await resolveHubConfig().then(
      () => null,
      (e: Error) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("menteo-test.pod.synap.live");
    expect(err!.message).toContain("antoinesrvt.synap.live");
    expect(err!.message).toContain("synap pods add");
    expect(err!.message).toContain("SYNAP_HUB_API_KEY");
    expect(err!.message).not.toContain("key-active");
  });

  it("url-only with no saved pod at all: throws naming the pod that was named", async () => {
    vi.stubEnv("SYNAP_POD_URL", OTHER);
    await expect(resolveHubConfig()).rejects.toThrow(/menteo-test\.pod\.synap\.live/);
  });

  it("trailing slash and case do not matter", async () => {
    writeConfig(both);
    vi.stubEnv("SYNAP_POD_URL", `${OTHER.toUpperCase()}/`);
    expect((await resolveHubConfig()).apiKey).toBe("key-other");
    writeConfig({ perso: { podUrl: `${ACTIVE}/`, hubApiKey: "key-active" } });
    vi.stubEnv("SYNAP_POD_URL", ACTIVE.toUpperCase());
    expect((await resolveHubConfig()).apiKey).toBe("key-active");
  });

  it("a profile with an empty key is not a credential: refuses, even when it is the active pod", async () => {
    writeConfig({ perso: both.perso, "menteo-test": { podUrl: OTHER, hubApiKey: "" } });
    vi.stubEnv("SYNAP_POD_URL", OTHER);
    await expect(resolveHubConfig()).rejects.toThrow(/no key is saved for it/);
    writeConfig({ perso: { podUrl: ACTIVE, hubApiKey: "" } });
    vi.stubEnv("SYNAP_POD_URL", ACTIVE);
    await expect(resolveHubConfig()).rejects.toThrow(/no key is saved for it/);
  });
});

describe("resolveHubConfig: the other rungs are unchanged", () => {
  it("both env vars: the env pair wins, whatever is saved", async () => {
    writeConfig(both);
    vi.stubEnv("SYNAP_POD_URL", OTHER);
    vi.stubEnv("SYNAP_HUB_API_KEY", "env-key");
    expect(await resolveHubConfig()).toMatchObject({ podUrl: OTHER, apiKey: "env-key" });
    vi.stubEnv("SYNAP_POD_URL", "https://unsaved.example.test");
    expect(await resolveHubConfig()).toMatchObject({ podUrl: "https://unsaved.example.test", apiKey: "env-key" });
  });

  it("neither: the active pod", async () => {
    writeConfig(both);
    expect(await resolveHubConfig()).toMatchObject({ podUrl: ACTIVE, apiKey: "key-active" });
  });

  it("neither and nothing saved: the old 'No pod configured' error", async () => {
    await expect(resolveHubConfig()).rejects.toThrow("No pod configured. Run: synap pods add");
  });

  it("explicit flags still win over the env", async () => {
    writeConfig(both);
    vi.stubEnv("SYNAP_POD_URL", OTHER);
    expect(await resolveHubConfig({ podUrl: "https://flag.example.test", apiKey: "flag-key" })).toMatchObject({
      podUrl: "https://flag.example.test",
      apiKey: "flag-key",
    });
  });
});
