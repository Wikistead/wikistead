// Extension packages and their integrity check. Crypto is injected (the server passes ed25519 and
// sha-256 from node:crypto).
//
// The signature covers both the canonical manifest JSON and the code hash, so editing the manifest
// (and the capabilities and domains it requests) after signing fails verification.

import type { ExtensionManifest } from "./manifest.js";

export interface ExtensionPackage {
  readonly format: "wikistead-extension/1";
  readonly manifest: ExtensionManifest;
  /** The extension's code (one JavaScript module, run inside the frame only). */
  readonly code: string;
  readonly signatureKeyId: string;
  /** Base64 signature over `packageDigest(manifest, codeHash)`. */
  readonly signature: string;
}

export interface PackageCrypto {
  sha256Hex(data: string): string;
  verify(keyId: string, signatureB64: string, message: string): boolean;
}

export interface TrustState {
  readonly trustedKeys: ReadonlySet<string>;
  readonly revokedKeys: ReadonlySet<string>;
  /** `${id}@${version}` */
  readonly revokedVersions: ReadonlySet<string>;
}

export type PackageVerdict =
  | { ok: true; packageHash: string }
  | { ok: false; reason: "malformed" | "unsigned" | "untrusted_key" | "revoked" | "bad_signature" };

/** Deterministic JSON: object keys sorted at every level. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** The message a package signature is made over. */
export function packageDigest(manifest: ExtensionManifest, codeHashHex: string, c: PackageCrypto): string {
  return `wikistead-extension/1\n${c.sha256Hex(canonicalJson(manifest))}\n${codeHashHex}`;
}

/** Verify signature, signer and revocation. The manifest's own shape is checked by validateManifest. */
export function verifyExtensionPackage(pkg: ExtensionPackage, trust: TrustState, c: PackageCrypto): PackageVerdict {
  if (pkg.format !== "wikistead-extension/1" || typeof pkg.code !== "string" || !pkg.manifest) return { ok: false, reason: "malformed" };
  if (!pkg.signature || !pkg.signatureKeyId) return { ok: false, reason: "unsigned" };
  if (!trust.trustedKeys.has(pkg.signatureKeyId)) return { ok: false, reason: "untrusted_key" };
  if (trust.revokedKeys.has(pkg.signatureKeyId) || trust.revokedVersions.has(`${pkg.manifest.id}@${pkg.manifest.version}`)) return { ok: false, reason: "revoked" };
  const codeHash = c.sha256Hex(pkg.code);
  const digest = packageDigest(pkg.manifest, codeHash, c);
  if (!c.verify(pkg.signatureKeyId, pkg.signature, digest)) return { ok: false, reason: "bad_signature" };
  return { ok: true, packageHash: c.sha256Hex(digest) };
}
