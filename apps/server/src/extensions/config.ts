// Operator settings for extensions, read per call. Each parser rejects anything it does not fully understand.
import { createPublicKey, type KeyObject } from 'node:crypto'
import { readIntEnv } from '../env-number.js'

export const DEFAULT_MAX_PACKAGE_BYTES = 5_000_000

/**
 * EXTENSION_FRAME_ORIGIN for a workspace: the cookieless origin its installed extensions run on.
 * `{tenant}` is replaced by the slug. Null (installed extensions stay dormant) when
 * unset, not a URL, not http(s), or carrying a path, query or credentials.
 */
export function extensionFrameOrigin(tenantSlug: string, raw: string | undefined = process.env.EXTENSION_FRAME_ORIGIN): string | null {
  if (!raw || !/^[a-z0-9-]+$/.test(tenantSlug)) return null
  let u: URL
  try {
    u = new URL(raw.replaceAll('{tenant}', tenantSlug))
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return null
  return u.origin
}

/** EXTENSION_TRUSTED_KEYS: key id → ed25519 public key. Any malformed entry empties the whole map. */
export function trustedExtensionKeys(raw: string | undefined = process.env.EXTENSION_TRUSTED_KEYS): Map<string, KeyObject> {
  const out = new Map<string, KeyObject>()
  if (!raw) return out
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return new Map() }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map()
  for (const [id, b64] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id) || typeof b64 !== 'string') return new Map()
    try {
      const key = createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' })
      if (key.asymmetricKeyType !== 'ed25519') return new Map()
      out.set(id, key)
    } catch {
      return new Map()
    }
  }
  return out
}

/** The operator's package-size ceiling. The plan's own number applies on top, and the smaller wins. */
export function operatorMaxPackageBytes(): number {
  return readIntEnv('EXTENSION_MAX_PACKAGE_BYTES', process.env.EXTENSION_MAX_PACKAGE_BYTES, DEFAULT_MAX_PACKAGE_BYTES)
}
