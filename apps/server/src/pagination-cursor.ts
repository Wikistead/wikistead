import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

// Opaque cursor for public list endpoints (`nextCursor` out, `?cursor=` in). The route's keyset
// position is sealed with AES-256-GCM, so it cannot be read or forged. The tenant id and a per-endpoint
// `scope` (e.g. `space-pages:<spaceId>`) are authenticated data, so a cursor only opens in the workspace
// and list that issued it. Any failure is a 400 `invalid_cursor`. It never restarts from the top.
// The key is derived from SPACE_CURSOR_SECRET (or GUEST_TOKEN_SECRET) with its own domain separator.

const IV_LEN = 12
const TAG_LEN = 16
const DOMAIN = 'list-cursor:v1'

/** A refusal for a cursor that is malformed, tampered, or minted for another workspace or endpoint. */
export class InvalidCursorError extends Error {
  readonly statusCode = 400
  readonly code = 'invalid_cursor'
  constructor() {
    super('the cursor is not valid for this request; start again without it')
    this.name = 'InvalidCursorError'
  }
}

function deriveKey(): Buffer {
  const raw = process.env.SPACE_CURSOR_SECRET || process.env.GUEST_TOKEN_SECRET
  if (!raw) {
    throw new Error('SPACE_CURSOR_SECRET (or GUEST_TOKEN_SECRET) is not set — refusing to mint a list cursor with a forgeable key')
  }
  return createHash('sha256').update(DOMAIN).update('\0').update(raw).digest()
}

const aadOf = (tenantId: string, scope: string): Buffer => Buffer.from(`${tenantId}\0${scope}`, 'utf8')

/** Seal a route-internal keyset position into the opaque token a client sees as `nextCursor`. */
export function sealCursor(raw: string, tenantId: string, scope: string): string {
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', deriveKey(), iv)
  cipher.setAAD(aadOf(tenantId, scope))
  const ct = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()])
  return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64url')
}

/** `sealCursor` for an optional position: `null` (no more pages) stays `null`. */
export function sealNext(raw: string | null | undefined, tenantId: string, scope: string): string | null {
  return raw == null ? null : sealCursor(raw, tenantId, scope)
}

/**
 * Open a client-supplied cursor. Absent or empty means "first page" and returns `undefined`. Anything
 * that does not authenticate for exactly this tenant and scope throws `InvalidCursorError`.
 */
export function openCursor(token: string | undefined | null, tenantId: string, scope: string): string | undefined {
  if (token == null || token === '') return undefined
  try {
    const buf = Buffer.from(token, 'base64url')
    if (buf.length < IV_LEN + TAG_LEN) throw new InvalidCursorError()
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(), buf.subarray(0, IV_LEN))
    decipher.setAAD(aadOf(tenantId, scope))
    decipher.setAuthTag(buf.subarray(buf.length - TAG_LEN))
    return Buffer.concat([decipher.update(buf.subarray(IV_LEN, buf.length - TAG_LEN)), decipher.final()]).toString('utf8')
  } catch {
    throw new InvalidCursorError()
  }
}

/** Parse a `limit` query value to an integer. Returns `undefined` when absent or not a number (each route clamps). */
export function limitParam(raw: string | number | undefined | null): number | undefined {
  if (raw == null || raw === '') return undefined
  const n = typeof raw === 'number' ? Math.trunc(raw) : Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : undefined
}
