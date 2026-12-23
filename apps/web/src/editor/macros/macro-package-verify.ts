// Integrity checks for user-macro packages: signature and content hash are verified on install and
// update. Tampered, unsigned or revoked ones are refused. The trust tier comes from the signing key,
// never the manifest.

export type TrustTier = "first-party" | "community";

// The signed manifest. Declared capabilities are disclosure. The host decides what to grant.
export interface MacroManifest {
  readonly id: string;
  readonly version: string;
  readonly license: string;
  readonly capabilities: readonly string[];
  readonly contentHash: string; // bound by the signature
}
export interface SignedPackage {
  readonly manifest: MacroManifest;
  readonly signatureKeyId: string; // determines the tier
  readonly signature: string;
  readonly content: string;
}

export interface VerifyDeps {
  // Verifies the signature over the content hash.
  verifySignature: (keyId: string, signature: string, contentHash: string) => boolean;
  hashContent: (content: string) => string;
  trustedKeys: ReadonlyMap<string, TrustTier>; // platform key is first-party, author keys are community
  revokedKeys: ReadonlySet<string>;
  revokedVersions: ReadonlySet<string>; // `${id}@${version}`
}

export type VerifyResult =
  | { ok: true; tier: TrustTier }
  | { ok: false; reason: "unsigned" | "untrusted_key" | "revoked" | "hash_mismatch" | "bad_signature" };

// Cheap checks first, signature last.
export function verifyPackage(pkg: SignedPackage, deps: VerifyDeps): VerifyResult {
  if (!pkg.signature || !pkg.signatureKeyId) return { ok: false, reason: "unsigned" };
  const tier = deps.trustedKeys.get(pkg.signatureKeyId);
  if (!tier) return { ok: false, reason: "untrusted_key" };
  if (deps.revokedKeys.has(pkg.signatureKeyId)) return { ok: false, reason: "revoked" };
  if (deps.revokedVersions.has(`${pkg.manifest.id}@${pkg.manifest.version}`)) return { ok: false, reason: "revoked" };
  if (deps.hashContent(pkg.content) !== pkg.manifest.contentHash) return { ok: false, reason: "hash_mismatch" };
  if (!deps.verifySignature(pkg.signatureKeyId, pkg.signature, pkg.manifest.contentHash)) return { ok: false, reason: "bad_signature" };
  return { ok: true, tier };
}

// major.minor.patch compare for downgrade detection. Missing parts are 0.
function cmpVersion(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

// A version change needs admin re-approval, listing new capabilities.
export interface UpdateDecision {
  readonly needsReapproval: boolean;
  readonly addedCapabilities: readonly string[];
  readonly isDowngrade: boolean;
}
export function updateDecision(installed: MacroManifest, candidate: MacroManifest): UpdateDecision {
  const sameVersion = installed.version === candidate.version;
  const added = candidate.capabilities.filter((c) => !installed.capabilities.includes(c));
  return {
    needsReapproval: !sameVersion,
    addedCapabilities: added,
    isDowngrade: cmpVersion(candidate.version, installed.version) < 0,
  };
}
