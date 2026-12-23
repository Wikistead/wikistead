// User-macro package verification: unsigned, unknown-signer, tampered, badly signed and revoked
// packages are refused, the tier comes from the signing key, and updates need re-approval. Crypto is injected.
import { describe, it, expect } from "vitest";
import { verifyPackage, updateDecision, type SignedPackage, type VerifyDeps, type MacroManifest } from "./macro-package-verify";

const HASH = (c: string) => `h:${c}`; // deterministic fake content hash
const manifest = (over: Partial<MacroManifest> = {}): MacroManifest => ({
  id: "acme.chart", version: "1.0.0", license: "MIT", capabilities: ["theme"], contentHash: HASH("BODY"), ...over,
});
const pkg = (over: Partial<SignedPackage> = {}): SignedPackage => ({
  manifest: manifest(), signatureKeyId: "platform", signature: "sig", content: "BODY", ...over,
});
const deps = (over: Partial<VerifyDeps> = {}): VerifyDeps => ({
  verifySignature: () => true,
  hashContent: HASH,
  trustedKeys: new Map([["platform", "first-party"], ["alice", "community"]]),
  revokedKeys: new Set(),
  revokedVersions: new Set(),
  ...over,
});

describe("verifyPackage", () => {
  it("accepts a well-signed package and derives the tier from the signing key", () => {
    expect(verifyPackage(pkg(), deps())).toEqual({ ok: true, tier: "first-party" });
    expect(verifyPackage(pkg({ signatureKeyId: "alice" }), deps())).toEqual({ ok: true, tier: "community" });
  });

  it("ignores a first-party claim in a community package's manifest", () => {
    // the tier comes from the key, never the manifest
    const forged = pkg({ signatureKeyId: "alice", manifest: manifest({ id: "evil", capabilities: ["theme", "network"] }) });
    expect(verifyPackage(forged, deps())).toEqual({ ok: true, tier: "community" });
  });

  it("refuses unsigned, unknown-signer, tampered and badly signed packages", () => {
    expect(verifyPackage(pkg({ signature: "" }), deps())).toMatchObject({ ok: false, reason: "unsigned" });
    expect(verifyPackage(pkg({ signatureKeyId: "mallory" }), deps())).toMatchObject({ ok: false, reason: "untrusted_key" });
    expect(verifyPackage(pkg({ content: "TAMPERED" }), deps())).toMatchObject({ ok: false, reason: "hash_mismatch" });
    expect(verifyPackage(pkg(), deps({ verifySignature: () => false }))).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a revoked key and a revoked version", () => {
    expect(verifyPackage(pkg(), deps({ revokedKeys: new Set(["platform"]) }))).toMatchObject({ ok: false, reason: "revoked" });
    expect(verifyPackage(pkg(), deps({ revokedVersions: new Set(["acme.chart@1.0.0"]) }))).toMatchObject({ ok: false, reason: "revoked" });
  });

  it("checks the hash before the signature", () => {
    let sigCalled = false;
    const r = verifyPackage(pkg({ content: "X" }), deps({ verifySignature: () => { sigCalled = true; return true; } }));
    expect(r).toMatchObject({ ok: false, reason: "hash_mismatch" });
    expect(sigCalled).toBe(false);
  });
});

describe("updateDecision", () => {
  it("requires admin re-approval for a new version but not for the same version", () => {
    expect(updateDecision(manifest(), manifest({ version: "1.1.0" })).needsReapproval).toBe(true);
    expect(updateDecision(manifest(), manifest()).needsReapproval).toBe(false);
  });

  it("lists newly requested capabilities", () => {
    const d = updateDecision(manifest({ capabilities: ["theme"] }), manifest({ version: "2.0.0", capabilities: ["theme", "network"] }));
    expect(d.addedCapabilities).toEqual(["network"]);
    expect(d.needsReapproval).toBe(true);
  });

  it("flags a downgrade", () => {
    expect(updateDecision(manifest({ version: "2.0.0" }), manifest({ version: "1.0.0" })).isDowngrade).toBe(true);
    expect(updateDecision(manifest({ version: "1.0.0" }), manifest({ version: "1.2.0" })).isDowngrade).toBe(false);
  });
});
