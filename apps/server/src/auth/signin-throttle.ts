// Password sign-in throttling that can't be used to lock someone else out (OWASP "Account Lockout";
// NIST SP 800-63B-4 §3.2.2). Counters are kept whether or not the account exists, so they don't
// reveal which addresses do.
//
//   pair     (address, IP)  after `pairFree` failures, a doubling wait for this source on this address
//   ip       (IP)           the same, against spraying. It also keeps scrypt off the thread pool in a flood
//   account  (address)      failures from all sources, cleared on success or password reset. At
//                           `challengeAt` the caller asks for a bot challenge if it has one. At
//                           `accountMax`, sources that never signed in to the address are refused.
//
// Waits are checked before the password is verified. The cap is refused after a real KDF, so it costs
// the same as a wrong password. The client IP is `req.ip` (see ../trust-proxy.ts). If Valkey is
// unreachable, sign-in is refused (fail closed).

import { captureError } from '@wikistead/hooks'

/** The subset of ioredis this needs, so tests can pass a fake. */
export interface ThrottleStore {
  get(key: string): Promise<string | null>
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>
  del(...keys: string[]): Promise<unknown>
}

export interface SigninThrottleLimits {
  /** Failures for one (address, IP) before the first wait. */
  pairFree: number
  /** Failures from one IP (any address) before the first wait. */
  ipFree: number
  /** The first wait, doubled by each further failure. NIST §3.2.2's example runs 30 seconds to an hour. */
  baseDelayS: number
  maxDelayS: number
  /** How long a pair or IP count survives without a new failure. Must exceed maxDelayS. */
  memoryS: number
  /** Consecutive failures on an address after which the caller asks for a bot challenge, if it can. */
  challengeAt: number
  /** NIST §3.2.2's cap on consecutive failures for one account (100 is the upper bound it allows). */
  accountMax: number
  /** How long the consecutive-failure count survives without a new failure. */
  accountMemoryS: number
  /** How long a source stays "known" for an address after a successful sign-in from it. */
  knownS: number
}

const num = (raw: string | undefined, fallback: number) => {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** The env-tunable numbers, as raw strings. Each caller names its own variables. */
export interface SigninThrottleEnv {
  pairFree?: string
  ipFree?: string
  baseDelayS?: string
  maxDelayS?: string
  challengeAt?: string
  accountMax?: string
}

/** The defaults, overridable per caller (test suites raise them). */
export function signinThrottleLimits(raw: SigninThrottleEnv = {}): SigninThrottleLimits {
  const maxDelayS = num(raw.maxDelayS, 60 * 60)
  return {
    pairFree: num(raw.pairFree, 5),
    ipFree: num(raw.ipFree, 30),
    baseDelayS: num(raw.baseDelayS, 30),
    maxDelayS,
    memoryS: Math.max(24 * 60 * 60, maxDelayS * 2),
    challengeAt: num(raw.challengeAt, 10),
    accountMax: num(raw.accountMax, 100),
    accountMemoryS: 30 * 24 * 60 * 60,
    knownS: 90 * 24 * 60 * 60,
  }
}

export type SigninThrottleKeys = {
  pair: string
  pairWait: string
  ip: string
  ipWait: string
  account: string
  known: string
}

/**
 * `ns` separates the surfaces: `local:<tenant>` for a tenant's local credentials, `acct:signin` for an
 * optional account issuer.
 */
export function signinThrottleKeys(ns: string, address: string, ip: string): SigninThrottleKeys {
  return {
    pair: `rl:${ns}:pair:${address}:${ip}`,
    pairWait: `wait:${ns}:pair:${address}:${ip}`,
    ip: `rl:${ns}:ip:${ip}`,
    ipWait: `wait:${ns}:ip:${ip}`,
    account: `rl:${ns}:acct:${address}`,
    known: `known:${ns}:${address}:${ip}`,
  }
}

/** The address-only keys a password reset or an unlock link clears (the per-source ones belong to the sources). */
export function signinAccountKeys(ns: string, address: string): string[] {
  return [`rl:${ns}:acct:${address}`]
}

export type SigninPrecheck =
  /** A wait is running for this source (pair or IP): refuse with 429 and Retry-After, before any KDF. */
  | { verdict: 'wait'; retryAfterS: number }
  | {
      verdict: 'proceed'
      /** The address is past `challengeAt`: ask for a bot challenge if the caller has one. */
      challenge: boolean
      /** The address is at the cap and this source has never signed in to it: verify (for the timing) and refuse uniformly. */
      capped: boolean
    }

const log = (msg: string, err: unknown) => console.error(`[auth:signin-throttle] ${msg}`, err)

/** The seconds left on a wait key (its value is the epoch-ms it ends at), or 0 when none is running. */
async function waitLeft(store: ThrottleStore, key: string, now: number): Promise<number> {
  const until = Number(await store.get(key))
  return Number.isFinite(until) && until > now ? Math.ceil((until - now) / 1000) : 0
}

export async function precheckSignin(store: ThrottleStore, keys: SigninThrottleKeys, limits: SigninThrottleLimits, now = Date.now()): Promise<SigninPrecheck> {
  try {
    const left = Math.max(await waitLeft(store, keys.ipWait, now), await waitLeft(store, keys.pairWait, now))
    if (left > 0) return { verdict: 'wait', retryAfterS: left }
    const failures = Number(await store.get(keys.account)) || 0
    const capped = failures >= limits.accountMax && !(await store.get(keys.known))
    return { verdict: 'proceed', challenge: failures >= limits.challengeAt, capped }
  } catch (err) {
    captureError(err, { worker: 'signin-throttle' }) // every sign-in is refused while this lasts
    log('counters unreadable — refusing (fail closed)', err)
    return { verdict: 'wait', retryAfterS: limits.baseDelayS }
  }
}

/** The wait after the n-th failure of a bucket that allows `free` before waiting: 0, then base, 2·base, 4·base ... up to max. */
export function backoffSeconds(n: number, free: number, limits: Pick<SigninThrottleLimits, 'baseDelayS' | 'maxDelayS'>): number {
  if (n < free) return 0
  // Clamp the exponent, since the cap is reached long before 30.
  return Math.min(limits.maxDelayS, limits.baseDelayS * 2 ** Math.min(n - free, 30))
}

async function bump(store: ThrottleStore, count: string, wait: string | null, free: number, memoryS: number, limits: SigninThrottleLimits, now: number): Promise<number> {
  const n = await store.incr(count)
  // Refresh on every failure so the count outlives any wait it caused.
  await store.expire(count, memoryS)
  if (wait) {
    const s = backoffSeconds(n, free, limits)
    if (s > 0) await store.set(wait, String(now + s * 1000), 'EX', s)
  }
  return n
}

/** Count one failed attempt. `reachedCap` is true exactly once per run-up, on the failure that brings the address to `accountMax`. */
export async function recordSigninFailure(store: ThrottleStore, keys: SigninThrottleKeys, limits: SigninThrottleLimits, now = Date.now()): Promise<{ reachedCap: boolean }> {
  try {
    await bump(store, keys.pair, keys.pairWait, limits.pairFree, limits.memoryS, limits, now)
    await bump(store, keys.ip, keys.ipWait, limits.ipFree, limits.memoryS, limits, now)
    const n = await bump(store, keys.account, null, Infinity, limits.accountMemoryS, limits, now)
    return { reachedCap: n === limits.accountMax }
  } catch (err) {
    captureError(err, { worker: 'signin-throttle', level: 'warning' })
    log('counters unwritable — a failure went uncounted', err)
    return { reachedCap: false }
  }
}

/**
 * After a successful sign-in, clear this source's and the address's counts and mark the source as
 * known. The IP count stays, since it covers attempts on other addresses.
 */
export async function recordSigninSuccess(store: ThrottleStore, keys: SigninThrottleKeys, limits: SigninThrottleLimits): Promise<void> {
  await store.del(keys.pair, keys.pairWait, keys.account).catch((err: unknown) => { captureError(err, { worker: 'signin-throttle', level: 'warning' }); log('could not clear counters after a success', err) })
  await store.set(keys.known, '1', 'EX', limits.knownS).catch((err: unknown) => { captureError(err, { worker: 'signin-throttle', level: 'warning' }); log('could not remember a known source', err) })
}
