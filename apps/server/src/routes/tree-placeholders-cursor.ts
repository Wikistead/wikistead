import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

// An encrypted continuation cursor for the placeholder walk. Unlike search/cursor.ts (signed but
// readable), its body holds ids of pages the client must not see, so it uses AES-256-GCM.
//
//   - (tenant, subject, space, branch) is the additional authenticated data, so a cursor from another
//     scope fails to decrypt.
//   - An expiry limits replay of a since-revoked grant, on top of the authz recheck at reveal time.
//   - Plaintext is padded to `PAD_BLOCK` buckets so the length doesn't show how much work remains.
// Any failure decodes to undefined and the walk restarts, without saying whether the cursor was valid.
export interface PlaceholderCursorScope {
  tenantId: string
  subject: string
  spaceId: string
  branchParentId: string | null
}

const IV_LEN = 12
const TAG_LEN = 16
// PKCS#7-style padding in 128-byte buckets (the pad value fits in one byte). Small enough not to
// inflate every cursor, large enough that a few queued ids share a bucket.
const PAD_BLOCK = 128

function pad(buf: Buffer): Buffer {
  const padLen = PAD_BLOCK - (buf.length % PAD_BLOCK)
  return Buffer.concat([buf, Buffer.alloc(padLen, padLen)])
}

function unpad(buf: Buffer): Buffer {
  const padLen = buf.length > 0 ? buf[buf.length - 1]! : 0
  if (padLen < 1 || padLen > PAD_BLOCK || padLen > buf.length) throw new Error('bad padding')
  return buf.subarray(0, buf.length - padLen)
}
// Long enough for a user scrolling a large tree in an open tab, short enough to limit replay of
// a cursor minted before a permission was revoked.
const CURSOR_TTL_MS = 15 * 60 * 1000

// Most of the plaintext is UUIDs (a `Frontier`'s `invisibleId` and ancestor `path`, or
// `GrantsPathState` candidate lists), repeated in full by JSON.stringify. A large frontier can
// reach ~16KB, and the cursor travels in a GET query string where nginx's default
// `large_client_header_buffers` is 8k (below Node's 16,384-byte `maxHeaderSize`). Interning stores
// each distinct uuid once as 16 raw bytes in a shared dictionary, and shared ancestors are common.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function uuidToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex')
}

function bytesToUuid(buf: Buffer, offset: number): string {
  const hex = buf.subarray(offset, offset + 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** A uuid-shaped string becomes `{ $u: <dictionary index> }`. Other values pass through
 * unchanged, so `T` round-trips exactly. */
function internUuids(value: unknown, dict: string[], seen: Map<string, number>): unknown {
  if (typeof value === 'string' && UUID_RE.test(value)) {
    let index = seen.get(value)
    if (index === undefined) {
      index = dict.length
      dict.push(value)
      seen.set(value, index)
    }
    return { $u: index }
  }
  if (Array.isArray(value)) return value.map((v) => internUuids(v, dict, seen))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, internUuids(v, dict, seen)]))
  }
  return value
}

function resolveUuids(value: unknown, dict: string[]): unknown {
  if (value && typeof value === 'object' && '$u' in value) {
    const index = (value as { $u: unknown }).$u
    if (typeof index === 'number') return dict[index]
  }
  if (Array.isArray(value)) return value.map((v) => resolveUuids(v, dict))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveUuids(v, dict)]))
  }
  return value
}

/** A cursor too large for the trip is an error, never a shortened frontier, which the user would
 * read as a complete walk. The caller lets it reach the route's default error handler. */
export class PlaceholderCursorTooLargeError extends Error {
  constructor(byteLength: number) {
    super(`placeholder-walk continuation cursor is ${byteLength} bytes, over the ${CURSOR_BYTE_BUDGET}-byte budget`)
    this.name = 'PlaceholderCursorTooLargeError'
  }
}

// ~4KB, leaving room in nginx's default 8k `large_client_header_buffers` (kept by the Helm
// chart's ingress) for the rest of the request line.
const CURSOR_BYTE_BUDGET = 4096

// Fails closed, like `auth/secret-crypto.ts`: the plaintext is real page ids, so an empty key
// would make cursors forgeable. Throws when both env vars are unset.
function deriveKey(): Buffer {
  const raw = process.env.PLACEHOLDER_CURSOR_SECRET || process.env.GUEST_TOKEN_SECRET
  if (!raw) {
    throw new Error(
      'PLACEHOLDER_CURSOR_SECRET (or GUEST_TOKEN_SECRET) is not set — refusing to mint a placeholder-walk ' +
      'continuation cursor with a forgeable key',
    )
  }
  // AES-256-GCM needs a 32-byte key, and the env var is an arbitrary-length secret shared with
  // `search/cursor.ts` and the guest token, so it is hashed to 32 bytes. A dedicated key is not
  // worth it for a short-lived cursor.
  return createHash('sha256').update(raw).digest()
}

// The scope is authenticated through the GCM tag but not stored in the plaintext.
function scopeAad(ctx: PlaceholderCursorScope): Buffer {
  return Buffer.from(`${ctx.tenantId}\x00${ctx.subject}\x00${ctx.spaceId}\x00${ctx.branchParentId ?? ''}`, 'utf8')
}

export function encodePlaceholderCursor<T>(state: T, ctx: PlaceholderCursorScope): string {
  const key = deriveKey()
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(scopeAad(ctx))
  const dict: string[] = []
  const interned = internUuids(state, dict, new Map())
  const uuids = Buffer.concat(dict.map(uuidToBytes)).toString('base64url')
  const payload = pad(Buffer.from(JSON.stringify({ exp: Date.now() + CURSOR_TTL_MS, uuids, state: interned }), 'utf8'))
  const ct = Buffer.concat([cipher.update(payload), cipher.final()])
  const tag = cipher.getAuthTag()
  const cursor = Buffer.concat([iv, ct, tag]).toString('base64url')
  if (cursor.length > CURSOR_BYTE_BUDGET) throw new PlaceholderCursorTooLargeError(cursor.length)
  return cursor
}

/** Returns the decoded state, or `undefined` for an absent, malformed, tampered, cross-scope or
 * expired cursor, which the caller treats as no cursor. Never throws. */
export function decodePlaceholderCursor<T>(cursor: string | undefined, ctx: PlaceholderCursorScope): T | undefined {
  if (!cursor) return undefined
  try {
    const key = deriveKey()
    const buf = Buffer.from(cursor, 'base64url')
    if (buf.length < IV_LEN + TAG_LEN) return undefined
    const iv = buf.subarray(0, IV_LEN)
    const tag = buf.subarray(buf.length - TAG_LEN)
    const ct = buf.subarray(IV_LEN, buf.length - TAG_LEN)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(scopeAad(ctx))
    decipher.setAuthTag(tag)
    const plaintext = unpad(Buffer.concat([decipher.update(ct), decipher.final()])).toString('utf8')
    const { exp, uuids, state } = JSON.parse(plaintext) as { exp: number; uuids: string; state: unknown }
    if (typeof exp !== 'number' || Date.now() > exp) return undefined
    const dictBuf = Buffer.from(uuids, 'base64url')
    const dict: string[] = []
    for (let offset = 0; offset < dictBuf.length; offset += 16) dict.push(bytesToUuid(dictBuf, offset))
    return resolveUuids(state, dict) as T
  } catch {
    // Wrong key, wrong scope, tampered data or malformed input: all restart the walk.
    return undefined
  }
}
