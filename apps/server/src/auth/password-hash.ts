// Password hashing with node:crypto scrypt. Parameters are stored with each hash
// (`s2$N$r$p$salt$hash`), so raising them upgrades credentials on next login. KDF runs are capped
// because libuv's thread pool is small and the callers are reachable unauthenticated. Never call
// these inside a transaction.
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCb) as (
  password: string | Buffer, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>

// OWASP's minimum for scrypt (2^17). Older hashes re-hash on next login (see needsRehash).
export const SCRYPT_N = 131072
export const SCRYPT_R = 8
export const SCRYPT_P = 1
const KEYLEN = 64
const SALT_BYTES = 16

/**
 * scrypt needs `128 * N * r` bytes and node refuses above `maxmem`, whose default is too small.
 * Derived from the parameters with headroom.
 */
export const maxmemFor = (n: number, r: number): number => Math.max(64 * 1024 * 1024, 256 * n * r)

// Concurrency cap: a FIFO of waiters, shared with the share-link password store.
const MAX_CONCURRENT_KDF = 4
let inFlight = 0
const waiting: (() => void)[] = []
export async function withKdfSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_CONCURRENT_KDF) await new Promise<void>((resolve) => waiting.push(resolve))
  inFlight++
  try {
    return await fn()
  } finally {
    inFlight--
    waiting.shift()?.()
  }
}

const enc = (b: Buffer) => b.toString('base64')

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const hash = await withKdfSlot(() => scrypt(password, salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: maxmemFor(SCRYPT_N, SCRYPT_R) }))
  return `s2$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${enc(salt)}$${enc(hash)}`
}

interface Parsed { N: number; r: number; p: number; salt: Buffer; hash: Buffer }
export function parseHash(stored: string): Parsed | null {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 's2') return null
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string]
  const N = Number(n), R = Number(r), P = Number(p)
  if (!Number.isInteger(N) || !Number.isInteger(R) || !Number.isInteger(P) || N <= 0 || R <= 0 || P <= 0) return null
  // Bound stored parameters so a row cannot dictate how much memory to allocate.
  if (N > 1 << 20 || R > 32 || P > 16) return null
  try {
    return { N, r: R, p: P, salt: Buffer.from(saltB64, 'base64'), hash: Buffer.from(hashB64, 'base64') }
  } catch { return null }
}

// Returns false, never throws, on a malformed record, so it looks like a wrong password.
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseHash(stored)
  if (!parsed) return false
  const { N, r, p, salt, hash } = parsed
  const maxmem = maxmemFor(N, r)
  let derived: Buffer
  try {
    derived = await withKdfSlot(() => scrypt(password, salt, hash.length, { N, r, p, maxmem }))
  } catch { return false }
  return derived.length === hash.length && timingSafeEqual(derived, hash)
}

// True when a verified password should be re-hashed with current parameters.
export function needsRehash(stored: string): boolean {
  const parsed = parseHash(stored)
  if (!parsed) return true
  return parsed.N !== SCRYPT_N || parsed.r !== SCRYPT_R || parsed.p !== SCRYPT_P
}

// Hash to verify against for unknown identifiers, so timing does not reveal which accounts exist.
let dummy: Promise<string> | null = null
export function dummyHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(32).toString('base64'))
  return dummy
}
