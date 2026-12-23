// Server-side checks for an uploaded extension package before anything is stored. Kept free of the
// database and request so they can be unit-tested. Order: structural checks, then the signature,
// then plan limits.
import {
  assistantTextHash,
  macroNamesOf,
  requestedGrant,
  reservedMacroNames,
  validateManifest,
  verifyExtensionPackage,
  type ExtensionManifest,
  type ExtensionPackage,
  type Grant,
  type PackageCrypto,
  type TrustState,
} from '@wikistead/extensions'

export interface PackageContext {
  /** Hosts this workspace owns (app and user-content). Never grantable as egress. */
  readonly reservedHosts: readonly string[]
  /** min(plan, operator) package-size cap, in bytes of code. */
  readonly maxPackageBytes: number
  readonly importMaxBytes: number
  readonly trust: TrustState
  readonly crypto: PackageCrypto
}

export type Refusal = { ok: false; status: 400 | 403 | 409 | 413 | 422; code: string; message: string; errors?: string[] }
export type CheckedPackage = { ok: true; manifest: ExtensionManifest; code: string; packageHash: string; signatureKeyId: string; codeBytes: number }

const refuse = (status: Refusal['status'], code: string, message: string, errors?: string[]): Refusal => ({ ok: false, status, code, message, ...(errors ? { errors } : {}) })

/** Shape, size, manifest and signature. Nothing about this workspace's other installs. */
export function checkPackage(raw: unknown, ctx: PackageContext): CheckedPackage | Refusal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refuse(400, 'package_malformed', 'the package must be a JSON object')
  const p = raw as Partial<ExtensionPackage>
  if (p.format !== 'wikistead-extension/1') return refuse(400, 'package_malformed', 'unknown package format')
  if (typeof p.code !== 'string' || typeof p.signature !== 'string' || typeof p.signatureKeyId !== 'string') return refuse(400, 'package_malformed', 'the package needs code, signature and signatureKeyId')
  const codeBytes = Buffer.byteLength(p.code, 'utf8')
  if (codeBytes > ctx.maxPackageBytes) return refuse(413, 'package_too_large', `the package is larger than ${ctx.maxPackageBytes} bytes`)
  const v = validateManifest(p.manifest, { origin: 'installed', importMaxBytes: ctx.importMaxBytes, reservedHosts: ctx.reservedHosts })
  if (!v.ok) return refuse(422, 'manifest_invalid', 'the manifest is not valid', v.errors)
  const verdict = verifyExtensionPackage(p as ExtensionPackage, ctx.trust, ctx.crypto)
  if (!verdict.ok) {
    const status = verdict.reason === 'malformed' ? 400 : 422
    return refuse(status, `package_${verdict.reason}`, `the package was refused: ${verdict.reason.replace('_', ' ')}`)
  }
  return { ok: true, manifest: v.manifest, code: p.code, packageHash: verdict.packageHash, signatureKeyId: p.signatureKeyId, codeBytes }
}

/** A macro name may not be claimed twice in a workspace, whether by the platform or by another install. */
export function nameClash(manifest: ExtensionManifest, otherInstalls: readonly ExtensionManifest[]): string[] {
  const taken = reservedMacroNames()
  for (const m of otherInstalls) for (const n of macroNamesOf(m)) taken.add(n)
  return macroNamesOf(manifest).filter((n) => taken.has(n))
}

/**
 * True when one more install would exceed the plan. Bundled extensions are not counted. Only new
 * installs are checked, so a downgrade does not remove existing ones.
 */
export function overInstallLimit(installedCount: number, maxInstalled: number): boolean {
  return installedCount + 1 > maxInstalled
}

/** Everything an admin approves: the grant, and the exact text the extension gives AI assistants. */
export function approvalAsk(manifest: ExtensionManifest, crypto: Pick<PackageCrypto, 'sha256Hex'>) {
  return { ...requestedGrant(manifest), assistantTextHash: assistantTextHash(manifest, crypto) }
}

/** The admin's approval must be the whole request, exactly (v1 has no partial grants). */
export function approvalMatches(manifest: ExtensionManifest, approve: unknown, crypto: Pick<PackageCrypto, 'sha256Hex'>): boolean {
  if (!approve || typeof approve !== 'object') return false
  const a = approve as Partial<Grant> & { assistantTextHash?: unknown }
  if (!Array.isArray(a.capabilities) || !Array.isArray(a.domains)) return false
  const want = approvalAsk(manifest, crypto)
  if (a.assistantTextHash !== want.assistantTextHash) return false
  const same = (x: readonly unknown[], y: readonly string[]) =>
    x.length === y.length && x.every((v) => typeof v === 'string') && [...(x as string[])].map((s) => s.trim().toLowerCase()).sort().join('\n') === [...y].map((s) => s.toLowerCase()).sort().join('\n')
  return same(a.capabilities, want.capabilities) && same(a.domains, want.domains)
}
