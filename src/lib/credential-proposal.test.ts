import { afterEach, describe, expect, it, vi } from "vitest";
import { asCredentialProposal, printCredentialProposal } from "./credential-proposal.js";

afterEach(() => vi.restoreAllMocks());

describe("a proposed credential write is never read as done", () => {
  it("reads a 202 body as a proposal, and a written credential as none", () => {
    expect(asCredentialProposal({ status: "proposed", proposalId: "p" })).toMatchObject({ proposalId: "p" });
    expect(asCredentialProposal({ id: "c", label: "Work key" })).toBeNull();
    expect(asCredentialProposal({ ok: true })).toBeNull();
  });

  it("says the key was not kept and gives the review link", () => {
    const out: string[] = [];
    for (const stream of ["log", "error"] as const) {
      vi.spyOn(console, stream).mockImplementation((...a) => void out.push(a.join(" ")));
    }
    printCredentialProposal(
      { status: "proposed", reviewUrl: "https://pod.example/open/p" },
      { asked: "Asked to replace the key.", keySent: true, podUrl: "https://pod.example" }
    );
    const text = out.join("\n");
    expect(text).toContain("NOT kept");
    expect(text).toContain("https://pod.example/open/p");
  });
});
