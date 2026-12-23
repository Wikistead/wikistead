import { randomBytes } from 'node:crypto'
import type IORedis from 'ioredis'
import type { PlaceholderCursorScope } from './tree-placeholders-cursor.js'

// A Valkey-backed pointer for the suspended state of `resolveTreePlaceholders` and
// `resolveGuestPlaceholders`. (The guest whole-space walk still uses the AES-GCM cursor in
// `tree-placeholders-cursor.ts`.) The client only holds a random token, and the state itself stays
// server-side, so there is nothing for the client to decrypt.
//
// The same token is refreshed (`SET … EX`) for the life of a walk and is not consumed on read,
// so a retried request stays idempotent. The client keeps its "load more" row ids unique with its
// own sequence number (`placeholderSeq` in lazy-tree.ts).
export const POINTER_TTL_S = 900 // 15 minutes, refreshed on every use (matches the AES-GCM cursor's own TTL)

const key = (token: string) => `phptr:${token}`

interface PointerRecord<T> {
  scope: PlaceholderCursorScope
  state: T
}

function sameScope(a: PlaceholderCursorScope, b: PlaceholderCursorScope): boolean {
  return a.tenantId === b.tenantId && a.subject === b.subject && a.spaceId === b.spaceId && a.branchParentId === b.branchParentId
}

/**
 * Create (no `existingToken`) or refresh a pointer record. Valkey errors are not caught: they
 * reach the route's error handler as a 500, like `PlaceholderCursorTooLargeError`. Never swallow
 * the rejection and return 200 without a cursor, or a truncated walk would look complete.
 */
export async function encodePlaceholderStatePointer<T>(
  valkey: IORedis,
  state: T,
  scope: PlaceholderCursorScope,
  existingToken?: string,
): Promise<string> {
  const token = existingToken ?? randomBytes(16).toString('base64url')
  const record: PointerRecord<T> = { scope, state }
  await valkey.set(key(token), JSON.stringify(record), 'EX', POINTER_TTL_S)
  return token
}

/**
 * Returns the decoded state, or `undefined` for an absent token, a Valkey miss (expired, evicted,
 * or Valkey restarted), a malformed record, or a cross-scope replay. Like
 * `decodePlaceholderCursor`, it never throws: a read miss means the caller reports `'expired'`,
 * unlike a write failure, which must surface as an error.
 */
export async function decodePlaceholderStatePointer<T>(
  valkey: IORedis,
  token: string | undefined,
  scope: PlaceholderCursorScope,
): Promise<T | undefined> {
  if (!token) return undefined
  const raw = await valkey.get(key(token))
  if (!raw) return undefined
  let record: PointerRecord<T>
  try {
    record = JSON.parse(raw) as PointerRecord<T>
  } catch {
    return undefined
  }
  if (!record.scope || !sameScope(record.scope, scope)) return undefined
  return record.state
}

/** Deletes the record when a resumed walk finishes, instead of waiting for the TTL. A walk that
 * finishes in one call never created a token. */
export async function deletePlaceholderStatePointer(valkey: IORedis, token: string): Promise<void> {
  await valkey.del(key(token))
}
