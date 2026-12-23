// Encrypted id tiebreaker for keyset cursors whose sort has no non-identifying column (listSpaces).
// The id must not appear in the cursor in any form computable without a secret: with a keyless hash,
// someone who knows a candidate id could confirm that a hidden space still exists. AES-256-GCM, keyed
// like tree-placeholders-cursor.ts.
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto'

const IV_LEN = 12
const TAG_LEN = 16

// Domain separation: modules that fall back to the same GUEST_TOKEN_SECRET still derive different keys.
const DOMAIN = 'space-cursor-id:v1'

// Fails closed: an empty key would make cursors forgeable.
function deriveKey(): Buffer {
  const raw = process.env.SPACE_CURSOR_SECRET || process.env.GUEST_TOKEN_SECRET
  if (!raw) {
    throw new Error('SPACE_CURSOR_SECRET (or GUEST_TOKEN_SECRET) is not set — refusing to mint a space-list cursor with a forgeable key')
  }
  // Hash the arbitrary-length secret down to the 32 bytes AES-256 needs.
  return createHash('sha256').update(DOMAIN).update('\0').update(raw).digest()
}

/**
 * Encrypts an id into an opaque, tamper-evident, URL-safe token. `tenantId` is bound as GCM AAD and
 * is required so no caller can mint an unbound cursor.
 */
export function encryptCursorId(id: string, tenantId: string): string {
  const key = deriveKey()
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(tenantId, 'utf8'))
  const ct = Buffer.concat([cipher.update(id, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, ct, tag]).toString('base64url')
}

/**
 * Decrypts a token from `encryptCursorId`. Returns null on any failure (malformed, tampered, wrong
 * key or wrong tenant), so callers restart from the top without learning which check failed.
 *
 * The result can be the empty string, so compare against `null` explicitly and avoid a truthiness test.
 *
 * A cursor minted for another tenant fails GCM authentication. RLS already prevents cross-tenant
 * matches, and this is defence in depth.
 */
export function decryptCursorId(token: string, tenantId: string): string | null {
  try {
    const key = deriveKey()
    const buf = Buffer.from(token, 'base64url')
    if (buf.length < IV_LEN + TAG_LEN) return null
    const iv = buf.subarray(0, IV_LEN)
    const tag = buf.subarray(buf.length - TAG_LEN)
    const ct = buf.subarray(IV_LEN, buf.length - TAG_LEN)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(tenantId, 'utf8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}
