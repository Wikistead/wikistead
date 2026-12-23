// Reserved internal sub prefixes, refused wherever an externally asserted subject becomes a
// principal. Member rows upsert on (tenant_id, sub), so an IdP or SCIM client that controls its own
// sub could otherwise collide with another connection's member. Subs read back from our own storage
// are internal and are not checked.
//
// Length: OpenFGA limits `user:<id>` to 512 UTF-8 bytes. 512 − 5 (`user:`) − 11 (longest prefix,
// `wc<8>_`) = 496 bytes. Counted in bytes because `.length` under-counts multi-byte characters.
export const RESERVED_SUB_RE = /^(wc[0-9a-f]{8}_|wlocal_|wacct_|wdel_)/

// `wacct_<uuid>` is a Wikistead account's member sub. Only the platform connection may carry it
// (see apps/server/src/auth/platform-subject-namespace.ts). A tenant-controlled IdP seating
// `wacct_<victim>` would list the attacker's workspace in the victim's account.
export const ACCOUNT_SUB_PREFIX = 'wacct_'
export const ACCOUNT_SUB_RE = /^wacct_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const MAX_EXTERNAL_SUB_LENGTH = 496

// `wdel_<uuid>` replaces an erased account's authorship in shared content (one value per erasure).
// Reserved so no live member can be created under it and inherit that authorship.
export const TOMBSTONE_SUB_PREFIX = 'wdel_'
export const TOMBSTONE_SUB_RE = /^wdel_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Whether a stored subject (bare, or as a `user:` principal) is an erasure tombstone. */
export function isTombstoneSub(sub: string): boolean {
  return sub.replace(/^user:/, '').startsWith(TOMBSTONE_SUB_PREFIX)
}

export type ExternalSubViolation = 'reserved' | 'too-long' | 'malformed'

// UTF-8 byte count without Buffer/TextEncoder, which this environment-neutral package cannot use.
const utf8ByteLength = (s: string): number => {
  let n = 0
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
  }
  return n
}

export function externalSubViolation(sub: string): ExternalSubViolation | null {
  if (RESERVED_SUB_RE.test(sub)) return 'reserved'
  if (utf8ByteLength(sub) > MAX_EXTERNAL_SUB_LENGTH) return 'too-long'
  // FGA rejects whitespace. Refuse it here so it does not fail later with a 500.
  if (sub.length === 0 || /\s/.test(sub)) return 'malformed'
  return null
}

// Throws the caller's usual failure so probing the reserved space looks like any other bad input.
export function assertExternalSub(sub: string, fail: (reason: ExternalSubViolation) => Error): void {
  const v = externalSubViolation(sub)
  if (v) throw fail(v)
}
