/**
 * The bundled template copy is never sent to a pod it is not made for.
 *
 * Driven through the real `launch` and `marketInstall` (real bundle), with the
 * network seams mocked: the pod /health, the marketplace, the hub door. What it
 * does not see: a CLI released before this check, and what the pod itself does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prompts from "prompts";
import { WORKSPACE_TEMPLATES } from "@synap-core/workspace-templates";

vi.mock("../src/lib/auth.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  getCpUrl: () => "https://cp.test",
  getStoredToken: () => null,
  isTokenLocallyExpired: () => false,
}));
vi.mock("../src/lib/installed.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  fetchInstalledSlugs: async () => new Set<string>(),
  fetchInstalledTemplates: async () => [],
  verifyStampLanded: async () => true,
}));
vi.mock("../src/lib/project.js", async (o) => ({ ...(await o<Record<string, unknown>>()), fetchProjects: async () => [] }));
const catalogCopy: { value: Record<string, unknown> | null } = { value: null };
vi.mock("../src/lib/cp-packages.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  fetchPackageDefinition: async () => catalogCopy.value,
}));
const hubPost = vi.fn(async (..._a: unknown[]) => ({ workspace: { status: "created", workspaceId: "ws-1", outcome: "created" } }));
vi.mock("../src/lib/hub-client.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  resolveHubConfig: async () => ({ podUrl: "https://pod.test", apiKey: "k", workspaceId: undefined }),
  hubPost: (...a: unknown[]) => hubPost(...a),
}));

const { launch } = await import("../src/commands/launch.js");
const { marketInstall } = await import("../src/commands/market.js");
const { bundledTemplateLevel, readPodTemplateLevel, templateLevelRefusal } = await import("../src/lib/pod-template-level.js");
const { log } = await import("../src/utils/logger.js");

const SLUG = "life-os";
const meta = WORKSPACE_TEMPLATES[SLUG]!.meta as { minPodLevel?: number };
const before = meta.minPodLevel;
/** What the pod answers on /health; null = it does not answer. */
let health: Record<string, unknown> | null;
let healthReads: number;
const said: string[] = [];

beforeEach(() => {
  meta.minPodLevel = 2;
  health = { status: "ok" };
  healthReads = 0;
  said.length = 0;
  catalogCopy.value = null;
  hubPost.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      const json = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body }) as unknown as Response;
      if (u === "https://pod.test/health") {
        healthReads++;
        if (health === null) throw new Error("no answer");
        return json(health);
      }
      if (u.startsWith("https://cp.test/")) return json({ packages: [{ id: "l", slug: SLUG, displayName: "Notes", category: "workspace", version: "h-1" }] });
      throw new Error(`unexpected fetch: ${u}`);
    })
  );
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
  vi.spyOn(console, "log").mockImplementation((...a) => void said.push(a.join(" ")));
  for (const level of ["success", "info", "warn", "error", "hint", "dim", "heading", "blank"] as const)
    vi.spyOn(log, level).mockImplementation(((m = "") => void said.push(String(m))) as never);
});
afterEach(() => {
  if (before === undefined) delete meta.minPodLevel;
  else meta.minPodLevel = before;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sent = () => hubPost.mock.calls.filter((c) => c[0] === "/packages/apply").length;
async function runLaunch() {
  prompts.inject(["__pod_wide__", "I keep notes", "personal", true]);
  await launch({ json: true });
  const out = said.map((l) => { try { return JSON.parse(l) as { results?: Array<{ slug: string; outcome: string; error?: string }> }; } catch { return null; } });
  return out.find((o) => o?.results)!.results!;
}

describe("synap launch", () => {
  it("a pod that names no level is an older pod: refused in words, nothing sent", async () => {
    const [r] = await runLaunch();
    expect(r).toMatchObject({ slug: SLUG, outcome: "failed" });
    expect(r!.error).toContain("Your pod is too old for this version of");
    expect(r!.error).toContain("Nothing was sent");
    expect(sent()).toBe(0);
  });

  it("a pod of the level gets the copy", async () => {
    health = { status: "ok", templateLevel: 2 };
    const [r] = await runLaunch();
    expect(r).toMatchObject({ slug: SLUG, outcome: "created" });
    expect(sent()).toBe(1);
  });

  it("a pod that does not answer is not called old, and gets nothing", async () => {
    health = null;
    const [r] = await runLaunch();
    expect(r!.error).toContain("Could not tell");
    expect(sent()).toBe(0);
  });

  it("a template that names no level is sent as before, and the pod is not asked", async () => {
    delete meta.minPodLevel;
    await runLaunch();
    expect(sent()).toBe(1);
    expect(healthReads).toBe(0);
  });
});

describe("synap market install", () => {
  it.each([{}, { dryRun: true }])("the bundled copy is refused on an older pod (%o)", async (opts) => {
    await expect(marketInstall(SLUG, opts)).rejects.toThrow("process.exit(1)");
    expect(said.join("\n")).toContain("Your pod is too old");
    expect(hubPost).not.toHaveBeenCalled();
  });

  it("a copy from the marketplace is not held up: it was served for this pod", async () => {
    catalogCopy.value = { workspaceName: "Notes", sourcePackage: { name: "@synap-core/workspace-templates", version: "999.0.0" } };
    await marketInstall(SLUG, {});
    expect(sent()).toBe(1);
  });
});

describe("the two readings", () => {
  const answering = (body: unknown, ok = true) => ({ fetch: (async () => ({ ok, status: ok ? 200 : 503, json: async () => body })) as unknown as typeof fetch });

  it("reads the level of the pod; silence is 1; a failed read is unknown", async () => {
    expect(await readPodTemplateLevel("https://p.test/", answering({ templateLevel: 3 }))).toBe(3);
    expect(await readPodTemplateLevel("https://p.test", answering({ status: "ok" }))).toBe(1);
    expect(await readPodTemplateLevel("https://p.test", answering({}, false))).toBe("unknown");
    expect(await readPodTemplateLevel("https://p.test", answering(null))).toBe("unknown");
  });

  it("refuses only below the level", () => {
    expect(bundledTemplateLevel(SLUG)).toBe(2);
    expect(templateLevelRefusal("Notes", 2, 1)).not.toBeNull();
    expect(templateLevelRefusal("Notes", 2, 2)).toBeNull();
    expect(templateLevelRefusal("Notes", 2, 3)).toBeNull();
    expect(templateLevelRefusal("Notes", 1, "unknown")).toBeNull();
  });
});
