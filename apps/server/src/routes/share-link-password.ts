import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { SCRYPT_N, SCRYPT_R, SCRYPT_P, maxmemFor, withKdfSlot } from '../auth/password-hash.js'

// Share-link password hashing. These passwords are low-entropy (a human types them), so unlike the
// sha256-hashed tokens elsewhere they use scrypt with a per-link salt. Parameters and the concurrency
// cap come from `auth/password-hash.ts`, because the share-link route is reachable without authentication.
const scrypt = promisify(scryptCb) as (
  password: string | Buffer, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>
const KEYLEN = 32
const SALT_LEN = 16
// Serialised as `scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>`, so raising the parameters later does not
// invalidate links issued under the old ones.
const PREFIX = 'scrypt'

// Older two-field rows were written with node's scrypt defaults. They must keep verifying, and they are
// upgraded in place via `needsSharePasswordRehash` when the plaintext is next available.
const LEGACY = { N: 16384, r: 8, p: 1 }

export async function hashSharePassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LEN)
  const derived = await withKdfSlot(() =>
    scrypt(password, salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: maxmemFor(SCRYPT_N, SCRYPT_R) }))
  return `${PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`
}

interface ParsedShareHash { N: number; r: number; p: number; salt: Buffer; hash: Buffer; legacy: boolean }

/**
 * Parses either format. Returns null for anything malformed, which the caller treats as a wrong
 * password (never a 500).
 */
export function parseSharePassword(stored: string): ParsedShareHash | null {
  const parts = stored.split('$')
  if (parts[0] !== PREFIX) return null
  let N: number, r: number, p: number, saltHex: string, hashHex: string, legacy: boolean
  if (parts.length === 6) {
    ;[, , , , saltHex, hashHex] = parts as [string, string, string, string, string, string]
    N = Number(parts[1]); r = Number(parts[2]); p = Number(parts[3]); legacy = false
  } else if (parts.length === 3) {
    ;[, saltHex, hashHex] = parts as [string, string, string]
    N = LEGACY.N; r = LEGACY.r; p = LEGACY.p; legacy = true
  } else return null
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N <= 0 || r <= 0 || p <= 0) return null
  // A stored record must not decide how much memory this process allocates.
  if (N > 1 << 20 || r > 32 || p > 16) return null
  const salt = Buffer.from(saltHex, 'hex')
  const hash = Buffer.from(hashHex, 'hex')
  if (salt.length !== SALT_LEN || hash.length !== KEYLEN) return null
  return { N, r, p, salt, hash, legacy }
}

// Constant-time verify. Malformed stored values return false, same as a wrong password.
export async function verifySharePassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false
  const parsed = parseSharePassword(stored)
  if (!parsed) return false
  const { N, r, p, salt, hash } = parsed
  let derived: Buffer
  try {
    derived = await withKdfSlot(() => scrypt(password, salt, hash.length, { N, r, p, maxmem: maxmemFor(N, r) }))
  } catch { return false }
  return derived.length === hash.length && timingSafeEqual(derived, hash)
}

/**
 * True when a value that just verified should be rewritten with the current parameters, matching the
 * rehash behaviour `password-hash.ts` applies to member passwords.
 */
export function needsSharePasswordRehash(stored: string): boolean {
  const parsed = parseSharePassword(stored)
  if (!parsed) return false // unreadable: nothing to upgrade, and it never verifies
  return parsed.N !== SCRYPT_N || parsed.r !== SCRYPT_R || parsed.p !== SCRYPT_P
}
