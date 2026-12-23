// Lockout must not let an attacker lock other users out (OWASP), and NIST SP 800-63B-4 §3.2.2 caps
// consecutive failures at 100 per account.
import { describe, it, expect } from 'vitest'
import {
  backoffSeconds, precheckSignin, recordSigninFailure, recordSigninSuccess, signinThrottleKeys, signinThrottleLimits,
  type ThrottleStore,
} from '../auth/signin-throttle.js'
import { localSigninLimits } from '../routes/auth-local.js'

class Fake implements ThrottleStore {
  m = new Map<string, string>()
  broken = false
  async get(k: string) { if (this.broken) throw new Error('down'); return this.m.get(k) ?? null }
  async incr(k: string) { if (this.broken) throw new Error('down'); const n = Number(this.m.get(k) ?? 0) + 1; this.m.set(k, String(n)); return n }
  async expire() { return 1 }
  async set(k: string, v: string) { if (this.broken) throw new Error('down'); this.m.set(k, v); return 'OK' }
  async del(...ks: string[]) { for (const k of ks) this.m.delete(k); return ks.length }
}

const L = signinThrottleLimits()
const NOW = 1_700_000_000_000
const ADDR = 'owner@example.test'
const keys = (ip: string) => signinThrottleKeys('t', ADDR, ip)
const fail = (s: Fake, ip: string, n = 1) => (async () => { for (let i = 0; i < n; i++) await recordSigninFailure(s, keys(ip), L, NOW) })()

describe('the defaults', () => {
  it('match the documented values', () => {
    expect(L).toMatchObject({ pairFree: 5, ipFree: 30, baseDelayS: 30, maxDelayS: 3600, challengeAt: 10, accountMax: 100 })
    expect(L.memoryS, 'memory should outlast the longest wait').toBeGreaterThan(L.maxDelayS)
  })

  it('backoff doubles from the first wait and stops at the ceiling', () => {
    expect([4, 5, 6, 7, 8, 12, 40].map((n) => backoffSeconds(n, 5, L))).toEqual([0, 30, 60, 120, 240, 3600, 3600])
  })

  it("takes the caller's overrides, and ignores one that is not a positive number", () => {
    expect(localSigninLimits({ LOCAL_LOGIN_PAIR_FREE: '50' }).pairFree).toBe(50)
    expect(localSigninLimits({ LOCAL_LOGIN_PAIR_FREE: 'junk' }).pairFree).toBe(5)
    expect(signinThrottleLimits({ maxDelayS: '100000' }).memoryS, 'the memory grows with the ceiling').toBe(200000)
  })
})

describe('the buckets', () => {
  it("delays only the attacker's source, not the owner's", async () => {
    const s = new Fake()
    await fail(s, '203.0.113.66', 20)
    expect((await precheckSignin(s, keys('203.0.113.66'), L, NOW)).verdict).toBe('wait')
    expect(await precheckSignin(s, keys('198.51.100.7'), L, NOW)).toEqual({ verdict: 'proceed', challenge: true, capped: false })
  })

  it('delays one source trying many addresses (per-IP bucket)', async () => {
    const s = new Fake()
    for (let i = 0; i < L.ipFree; i++) await recordSigninFailure(s, signinThrottleKeys('t', `a${i}@x.test`, '203.0.113.9'), L, NOW)
    expect(await precheckSignin(s, signinThrottleKeys('t', 'fresh@x.test', '203.0.113.9'), L, NOW)).toEqual({ verdict: 'wait', retryAfterS: 30 })
  })

  it('ends a wait on its own', async () => {
    const s = new Fake()
    await fail(s, '203.0.113.66', L.pairFree)
    expect(await precheckSignin(s, keys('203.0.113.66'), L, NOW)).toEqual({ verdict: 'wait', retryAfterS: 30 })
    expect((await precheckSignin(s, keys('203.0.113.66'), L, NOW + 30_000)).verdict).toBe('proceed')
  })

  it('applies the cap to new sources only and lets a known source clear it', async () => {
    const s = new Fake()
    await recordSigninSuccess(s, keys('198.51.100.7'), L)
    s.m.set(keys('').account, String(L.accountMax - 1))
    expect(await recordSigninFailure(s, keys('203.0.113.1'), L, NOW)).toEqual({ reachedCap: true })
    expect(await recordSigninFailure(s, keys('203.0.113.2'), L, NOW)).toEqual({ reachedCap: false })
    expect(await precheckSignin(s, keys('192.0.2.1'), L, NOW)).toEqual({ verdict: 'proceed', challenge: true, capped: true })
    expect(await precheckSignin(s, keys('198.51.100.7'), L, NOW)).toEqual({ verdict: 'proceed', challenge: true, capped: false })
    await recordSigninSuccess(s, keys('198.51.100.7'), L)
    expect(await precheckSignin(s, keys('192.0.2.1'), L, NOW)).toEqual({ verdict: 'proceed', challenge: false, capped: false })
  })

  it('fails closed when the store is unreachable', async () => {
    const s = new Fake(); s.broken = true
    expect((await precheckSignin(s, keys('198.51.100.7'), L, NOW)).verdict).toBe('wait')
  })
})
