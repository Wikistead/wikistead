// Community macro registry: submission policy (schema, OSI license, capability allowlist, size),
// the index, and the discovery site. Signature checks are in macro-package-verify.test.
import { describe, it, expect } from "vitest";
import { validateMacroSubmission, OSI_LICENSES, ALLOWED_CAPABILITIES } from "./macro-registry";
import type { MacroManifest } from "./macro-package-verify";
import { buildRegistryIndex, type AcceptedVersion } from "./macro-registry";
import { vetSubmission, renderRegistrySiteHtml } from "./macro-registry";
import type { SignedPackage, VerifyDeps } from "./macro-package-verify";

const manifest = (over: Partial<MacroManifest> = {}): MacroManifest => ({
  id: "cool-macro", version: "1.2.3", license: "MIT", capabilities: ["theme"], contentHash: "h", ...over,
});
const meta = { name: "Cool Macro", description: "does cool things" };

describe("validateMacroSubmission", () => {
  it("accepts a well-formed submission", () => {
    expect(validateMacroSubmission(manifest(), meta, "export default {}")).toEqual({ ok: true });
  });

  it("rejects a non-OSI license", () => {
    const r = validateMacroSubmission(manifest({ license: "LicenseRef-proprietary" }), meta, "x");
    expect(r.ok).toBe(false);
    expect((r as { errors: string[] }).errors.join(" ")).toMatch(/OSI-approved/);
  });

  it("accepts a copyleft OSI license, since registry macros are not bundled", () => {
    expect(validateMacroSubmission(manifest({ license: "AGPL-3.0-or-later" }), meta, "x")).toEqual({ ok: true });
    expect(OSI_LICENSES.has("GPL-3.0-only")).toBe(true);
  });

  it("rejects a capability outside the sandbox surface", () => {
    const r = validateMacroSubmission(manifest({ capabilities: ["theme", "fs.write"] }), meta, "x");
    expect(r.ok).toBe(false);
    expect((r as { errors: string[] }).errors.join(" ")).toMatch(/outside the sandbox/);
    expect(ALLOWED_CAPABILITIES.has("fs.write")).toBe(false);
  });

  it("rejects a bad id or non-semver version", () => {
    expect(validateMacroSubmission(manifest({ id: "Bad_Id" }), meta, "x").ok).toBe(false);
    expect(validateMacroSubmission(manifest({ version: "1.2" }), meta, "x").ok).toBe(false);
  });

  it("rejects oversize content by byte length", () => {
    const big = "a".repeat(300 * 1024);
    const r = validateMacroSubmission(manifest(), meta, big);
    expect(r.ok).toBe(false);
    expect((r as { errors: string[] }).errors.join(" ")).toMatch(/over the/);
  });

  it("rejects a non-http(s) homepage", () => {
    expect(validateMacroSubmission(manifest(), { ...meta, homepage: "javascript:alert(1)" }, "x").ok).toBe(false);
    expect(validateMacroSubmission(manifest(), { ...meta, homepage: "data:text/html,x" }, "x").ok).toBe(false);
    expect(validateMacroSubmission(manifest(), { ...meta, homepage: "https://ok.example/m" }, "x")).toEqual({ ok: true });
  });

  it("requires name and description and reports all errors at once", () => {
    const r = validateMacroSubmission(manifest({ id: "X", version: "v1", license: "nope" }), { name: "", description: "" }, "x");
    expect(r.ok).toBe(false);
    // id + version + license + name + description = 5 distinct errors.
    expect((r as { errors: string[] }).errors.length).toBeGreaterThanOrEqual(5);
  });
});

const accepted = (id: string, version: string, over: Partial<AcceptedVersion["meta"]> = {}): AcceptedVersion => ({
  manifest: { id, version, license: "MIT", capabilities: ["theme"], contentHash: `h-${id}-${version}` },
  meta: { name: `${id} ${version}`, description: "d", ...over },
  signatureKeyId: "author-key-1", publishedAt: "2026-07-13T00:00:00Z",
});

describe("buildRegistryIndex", () => {
  it("groups by id, sorts versions newest first and takes metadata from the latest", () => {
    const idx = buildRegistryIndex([accepted("alpha", "1.0.0", { name: "old" }), accepted("alpha", "1.2.0", { name: "new" }), accepted("beta", "0.1.0")]);
    expect(idx.formatVersion).toBe(1);
    const alpha = idx.macros.find((m) => m.id === "alpha")!;
    expect(alpha.latest).toBe("1.2.0");
    expect(alpha.versions.map((v) => v.version)).toEqual(["1.2.0", "1.0.0"]);
    expect(alpha.name).toBe("new");
    expect(idx.macros.map((m) => m.id)).toEqual(["alpha", "beta"]);
  });

  it("drops revoked versions, and macros whose versions are all revoked", () => {
    const idx = buildRegistryIndex(
      [accepted("alpha", "1.0.0"), accepted("alpha", "2.0.0"), accepted("gone", "1.0.0")],
      new Set(["alpha@2.0.0", "gone@1.0.0"]),
    );
    const alpha = idx.macros.find((m) => m.id === "alpha")!;
    expect(alpha.latest).toBe("1.0.0");
    expect(idx.macros.find((m) => m.id === "gone")).toBeUndefined();
  });

  it("includes contentHash and signatureKeyId per version, but not the content", () => {
    const idx = buildRegistryIndex([accepted("m", "1.0.0")]);
    const v = idx.macros[0]!.versions[0]!;
    expect(v.contentHash).toBe("h-m-1.0.0");
    expect(v.signatureKeyId).toBe("author-key-1");
    expect(v).not.toHaveProperty("content");
  });
});

// Toy crypto: the hash is the content reversed and the signature is the hash reversed.
const deps = (over: Partial<VerifyDeps> = {}): VerifyDeps => ({
  hashContent: (c) => `h:${c}`,
  verifySignature: (keyId, sig, hash) => sig === `sig:${keyId}:${hash}`,
  trustedKeys: new Map([["author-key-1", "community" as const]]),
  revokedKeys: new Set(),
  revokedVersions: new Set(),
  ...over,
});
const pkg = (over: Partial<SignedPackage> = {}, m: Partial<MacroManifest> = {}): SignedPackage => {
  const content = (over.content ?? "export default {}") as string;
  const manifest = { id: "cool-macro", version: "1.2.3", license: "MIT", capabilities: ["theme"], contentHash: `h:${content}`, ...m };
  return { manifest, signatureKeyId: "author-key-1", signature: `sig:author-key-1:${manifest.contentHash}`, content, ...over };
};

describe("vetSubmission", () => {
  it("accepts a signed, valid submission and reports the tier of its key", () => {
    expect(vetSubmission(pkg(), meta, deps())).toEqual({ ok: true, tier: "community" });
  });

  it("rejects content that does not match the signed hash before checking policy", () => {
    const r = vetSubmission({ ...pkg(), content: "malicious()" }, meta, deps());
    expect(r).toEqual({ ok: false, stage: "verify", reason: "hash_mismatch" });
  });

  it("refuses an untrusted or revoked signer without consulting policy", () => {
    expect(vetSubmission(pkg({ signatureKeyId: "unknown-key" }), meta, deps())).toEqual({ ok: false, stage: "verify", reason: "untrusted_key" });
    expect(vetSubmission(pkg(), meta, deps({ revokedKeys: new Set(["author-key-1"]) }))).toEqual({ ok: false, stage: "verify", reason: "revoked" });
  });

  it("reports policy errors only for verified content", () => {
    const p = pkg({}, { capabilities: ["theme", "fs.write"] });
    const signed = { ...p, signature: `sig:author-key-1:${p.manifest.contentHash}` };
    const r = vetSubmission(signed, meta, deps());
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ stage: "policy" });
    expect((r as { errors?: string[] }).errors!.join(" ")).toMatch(/outside the sandbox/);
  });

  it("checks the size cap against the verified content", () => {
    const big = "x".repeat(300 * 1024);
    const r = vetSubmission(pkg({ content: big }), meta, deps());
    expect(r).toMatchObject({ stage: "policy" });
    expect((r as { errors?: string[] }).errors!.join(" ")).toMatch(/over the/);
  });
});

describe("renderRegistrySiteHtml", () => {
  const idx = buildRegistryIndex([accepted("alpha", "1.0.0"), accepted("alpha", "1.1.0")]);

  it("lists each macro with its license and capabilities", () => {
    const html = renderRegistrySiteHtml(idx);
    expect(html).toContain("alpha 1.1.0");
    expect(html).toContain("MIT");
    expect(html).toContain("<code>theme</code>");
    expect(html).toContain("h-alpha-1.1.0"); // content hash per version
  });

  it("does not offer installation from the site", () => {
    const html = renderRegistrySiteHtml(idx);
    expect(html).toMatch(/admin console/i);
    expect(html).not.toMatch(/<form|<button|<script|wikistead:\/\//i);
  });

  it("escapes hostile discovery metadata rather than emitting it as markup", () => {
    const hostile = buildRegistryIndex([{
      manifest: { id: "evil", version: "1.0.0", license: "MIT", capabilities: ["<img src=x onerror=alert(1)>"], contentHash: "h" },
      meta: { name: '<script>alert("xss")</script>', description: '"><svg onload=alert(1)>' },
      signatureKeyId: "k", publishedAt: "2026-07-13T00:00:00Z",
    }]);
    const html = renderRegistrySiteHtml(hostile);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<svg onload");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });

  it("drops a non-http(s) homepage when rendering, since index.json can be edited", () => {
    const idx2 = buildRegistryIndex([accepted("js", "1.0.0", { homepage: "javascript:alert(1)" })]);
    const html = renderRegistrySiteHtml(idx2);
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<a href");
    // An http(s) homepage is linked.
    expect(renderRegistrySiteHtml(buildRegistryIndex([accepted("ok", "1.0.0", { homepage: "https://example.com/m" })])))
      .toContain('<a href="https://example.com/m"');
  });

  it("renders an empty registry", () => {
    expect(renderRegistrySiteHtml({ formatVersion: 1, macros: [] })).toContain("No macros published yet");
  });
});
