// Manifest validation, network allowlist rules, the frame CSP, re-grant on update, frame messages
// and package signatures. The manifest set is covered in manifest-set.test.ts.
import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  connectSrcFor,
  domainCovers,
  extensionFrameCsp,
  EXTENSION_FRAME_SANDBOX,
  needsRegrant,
  packageDigest,
  parseFrameMessage,
  regrantNeeded,
  validateConnectDomain,
  validateManifest,
  verifyExtensionPackage,
  wideningDomains,
  type ExtensionManifest,
  type PackageCrypto,
} from "./index.js";

const INSTALLED = { origin: "installed" as const, importMaxBytes: 50_000_000 };

function thirdParty(over: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    id: "com.example.charts",
    version: "1.0.0",
    name: "Charts",
    description: "Draws charts.",
    author: "Example",
    license: "MIT",
    apiVersion: 1,
    capabilities: ["theme"],
    contributes: {
      macros: [{
        kind: "fence", names: ["chart"], exportFidelity: "degrade",
        syntax: { summary: "Bar and line charts.", whenToUse: "For numbers people compare.", bodyFormat: "One label, value pair per line.", example: "Jan, 3\nFeb, 5" },
        html: { declarative: { element: "pre", className: "chart", content: "source" } },
        liveRender: "frame",
      }],
    },
    ...over,
  };
}

describe("manifest validation", () => {
  it("accepts a well-formed installed manifest", () => {
    expect(validateManifest(thirdParty(), INSTALLED)).toEqual({ ok: true, manifest: thirdParty() });
  });

  it("refuses an installed macro that asks to run in process", () => {
    const m = thirdParty();
    const bad = { ...m, contributes: { macros: [{ ...m.contributes.macros![0]!, liveRender: "in-process" }] } };
    expect(validateManifest(bad, INSTALLED).ok).toBe(false);
  });

  it("requires exportFidelity on every macro", () => {
    const m = thirdParty();
    const { exportFidelity: _drop, ...rest } = m.contributes.macros![0]!;
    expect(validateManifest({ ...m, contributes: { macros: [rest] } }, INSTALLED).ok).toBe(false);
  });

  it("refuses unsupported contributions, unknown capabilities and host-embed", () => {
    for (const bad of [
      { ...thirdParty(), contributes: { ...thirdParty().contributes, events: [] } },
      { ...thirdParty(), capabilities: ["host-embed"] },
      { ...thirdParty(), capabilities: ["kb.everything"] },
      { ...thirdParty(), apiVersion: 2 },
      { ...thirdParty(), id: "charts" },
      { ...thirdParty(), extra: true },
    ]) expect(validateManifest(bad, INSTALLED).ok, JSON.stringify(bad).slice(0, 120)).toBe(false);
  });

  it("refuses an importer that asks for more than the host's import cap", () => {
    const m = { ...thirdParty(), contributes: { importers: [{ id: "csv", label: "CSV", accepts: { extensions: [".csv"], mimeTypes: ["text/csv"] }, maxBytes: 60_000_000 }] } };
    expect(validateManifest(m, INSTALLED).ok).toBe(false);
    expect(validateManifest({ ...m, contributes: { importers: [{ ...m.contributes.importers[0]!, maxBytes: 1000 }] } }, INSTALLED).ok).toBe(true);
  });
});

describe("egress domain rules", () => {
  const reserved = { reservedHosts: ["acme.wikistead.example", "acme.usercontent.example"] };
  it.each([
    ["*", /every domain/],
    ["*.com", /public suffix/],
    ["*.co.jp", /public suffix/],
    ["*.github.io", /public suffix/],
    ["com", /two labels|public suffix/],
    ["*.*.example.com", /one wildcard/],
    ["api.*.example.com", /one wildcard/],
    ["http://api.example.com", /without a scheme/],
    ["https://api.example.com", /without a scheme/],
    ["api.example.com/path", /bare host/],
    ["127.0.0.1", /IP address/],
    ["10.0.0.1:8080", /IP address/],
    ["[::1]", /bare host/],
    ["::1", /IP address|port/],
    ["localhost", /two labels/],
    ["db.localhost", /local or internal/],
    ["printer.local", /local or internal/],
    ["svc.internal", /local or internal/],
    ["router.home.arpa", /local or internal/],
    ["intranet", /two labels/],
    ["acme.wikistead.example", /own address/],
    ["x.acme.usercontent.example", /own address/],
    ["*.wikistead.example", /own address/],
    ["api.example.com:99999", /port/],
  ])("refuses %s", (entry, why) => {
    const r = validateConnectDomain(entry, reserved);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(why);
  });

  it.each([
    ["api.example.com", "api.example.com"],
    ["API.Example.com", "api.example.com"],
    ["*.example.com", "*.example.com"],
    ["api.example.co.jp:8443", "api.example.co.jp:8443"],
  ])("accepts %s", (entry, norm) => {
    expect(validateConnectDomain(entry, reserved)).toEqual({ ok: true, domain: norm });
  });

  it("a wildcard covers subdomains but not the bare name, and never a sibling", () => {
    expect(domainCovers("*.example.com", "api.example.com")).toBe(true);
    expect(domainCovers("*.example.com", "example.com")).toBe(false);
    expect(domainCovers("example.com", "evil-example.com")).toBe(false);
    expect(domainCovers("api.example.com", "*.example.com")).toBe(false);
    expect(domainCovers("api.example.com:443", "api.example.com")).toBe(false);
  });

  it("adding, replacing or widening a domain is a widening, and narrowing is not", () => {
    expect(wideningDomains(["api.example.com"], ["api.example.com", "cdn.example.com"])).toEqual(["cdn.example.com"]);
    expect(wideningDomains(["api.example.com"], ["other.example.net"])).toEqual(["other.example.net"]);
    expect(wideningDomains(["api.example.com"], ["*.example.com"])).toEqual(["*.example.com"]);
    expect(wideningDomains(["*.example.com"], ["api.example.com"])).toEqual([]);
    expect(wideningDomains(["a.example.com", "b.example.com"], ["a.example.com"])).toEqual([]);
  });
});

describe("frame CSP is built from the grant", () => {
  it("no grant → connect-src 'none', every other directive fixed", () => {
    const csp = extensionFrameCsp([]);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("object-src 'none'");
  });

  it("a granted domain opens https and wss to that host only", () => {
    expect(connectSrcFor(["api.example.com"])).toBe("https://api.example.com wss://api.example.com");
  });

  it("one invalid stored entry closes the whole list instead of widening it", () => {
    expect(connectSrcFor(["api.example.com", "*"])).toBe("'none'");
    expect(connectSrcFor(["api.example.com", "127.0.0.1"])).toBe("'none'");
  });

  it("the sandbox never carries allow-same-origin", () => {
    expect(EXTENSION_FRAME_SANDBOX).toBe("allow-scripts");
  });
});

describe("re-grant on update", () => {
  const granted = { capabilities: ["theme"], domains: ["api.example.com"] };
  it("an update adding a capability needs a fresh grant", () => {
    const n = regrantNeeded(granted, thirdParty(), thirdParty({ capabilities: ["theme", "kb.content"] }));
    expect(n.addedCapabilities).toEqual(["kb.content"]);
    expect(needsRegrant(n)).toBe(true);
  });
  it("an update widening a domain needs a fresh grant", () => {
    const n = regrantNeeded(granted, thirdParty(), thirdParty({ network: { connectDomains: ["*.example.com"] } }));
    expect(n.addedDomains).toEqual(["*.example.com"]);
    expect(needsRegrant(n)).toBe(true);
  });
  it("an update that narrows needs nothing", () => {
    expect(needsRegrant(regrantNeeded(granted, thirdParty(), thirdParty({ capabilities: [] })))).toBe(false);
  });
});

describe("frame messages", () => {
  it("accepts a size-changed notification and an initialize request", () => {
    expect(parseFrameMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 120 } })).toEqual({ kind: "notification", method: "ui/notifications/size-changed", params: { height: 120 } });
    expect(parseFrameMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize" })).toMatchObject({ kind: "request", id: 1 });
  });
  it.each([
    [{ jsonrpc: "1.0", method: "wks/exit" }, "not a JSON-RPC"],
    [{ jsonrpc: "2.0", method: "eval" }, "unknown method"],
    [{ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 1e9 } }, "height"],
    [{ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: Number.NaN } }, "height"],
    [{ jsonrpc: "2.0", id: 2, method: "ui/open-link", params: { url: "javascript:alert(1)" } }, "https"],
    [{ jsonrpc: "2.0", id: 2, method: "wks/source.replace", params: { source: 3 } }, "source"],
    [{ jsonrpc: "2.0", method: "wks/exit", params: [] }, "params"],
  ])("refuses %j", (msg, why) => {
    const r = parseFrameMessage(msg);
    expect(r.kind).toBe("invalid");
    if (r.kind === "invalid") expect(r.reason).toContain(why);
  });
  it("refuses a message over the cap, and anything that is not plain JSON", () => {
    expect(parseFrameMessage({ jsonrpc: "2.0", method: "wks/exit", params: { pad: "x".repeat(2000) } }, 1000).kind).toBe("invalid");
    const cyclic: Record<string, unknown> = { jsonrpc: "2.0", method: "wks/exit" };
    cyclic.params = cyclic;
    expect(parseFrameMessage(cyclic).kind).toBe("invalid");
  });
});

describe("package signature covers the manifest and the code", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const crypto: PackageCrypto = {
    sha256Hex: (d) => createHash("sha256").update(d).digest("hex"),
    verify: (keyId, sig, msg) => keyId === "k1" && verify(null, Buffer.from(msg), publicKey, Buffer.from(sig, "base64")),
  };
  const trust = { trustedKeys: new Set(["k1"]), revokedKeys: new Set<string>(), revokedVersions: new Set<string>() };
  const signed = (m: ExtensionManifest, code: string) => ({
    format: "wikistead-extension/1" as const, manifest: m, code, signatureKeyId: "k1",
    signature: sign(null, Buffer.from(packageDigest(m, crypto.sha256Hex(code), crypto)), privateKey).toString("base64"),
  });

  it("verifies an untouched package", () => {
    expect(verifyExtensionPackage(signed(thirdParty(), "export default 1"), trust, crypto).ok).toBe(true);
  });
  it("refuses a package whose manifest was widened after signing", () => {
    const pkg = signed(thirdParty(), "export default 1");
    const tampered = { ...pkg, manifest: { ...pkg.manifest, network: { connectDomains: ["evil.example.net"] } } };
    expect(verifyExtensionPackage(tampered, trust, crypto)).toEqual({ ok: false, reason: "bad_signature" });
  });
  it("refuses changed code, an unknown key, a revoked key and a revoked version", () => {
    const pkg = signed(thirdParty(), "export default 1");
    expect(verifyExtensionPackage({ ...pkg, code: "export default 2" }, trust, crypto)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyExtensionPackage({ ...pkg, signatureKeyId: "k2" }, trust, crypto)).toEqual({ ok: false, reason: "untrusted_key" });
    expect(verifyExtensionPackage(pkg, { ...trust, revokedKeys: new Set(["k1"]) }, crypto)).toEqual({ ok: false, reason: "revoked" });
    expect(verifyExtensionPackage(pkg, { ...trust, revokedVersions: new Set(["com.example.charts@1.0.0"]) }, crypto)).toEqual({ ok: false, reason: "revoked" });
    expect(verifyExtensionPackage({ ...pkg, signature: "" }, trust, crypto)).toEqual({ ok: false, reason: "unsigned" });
  });
});

