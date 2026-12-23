// Parameters are read back from real hash output.
import { describe, it, expect } from 'vitest'
import { randomBytes, scrypt as scryptCb } from 'node:crypto'
import { promisify } from 'node:util'
import { hashPassword, verifyPassword, needsRehash } from '../auth/password-hash.js'
import {
  hashSharePassword, verifySharePassword, needsSharePasswordRehash, parseSharePassword,
} from '../routes/share-link-password.js'

// OWASP Password Storage Cheat Sheet, scrypt: N=2^17, r=8, p=1. This is a minimum, so higher values need no edit.
const OWASP_MIN_N = 131072
const OWASP_MIN_R = 8
const OWASP_MIN_P = 1
const scryptRaw = promisify(scryptCb) as (p: string, s: Buffer, k: number) => Promise<Buffer>
const scryptWith = promisify(scryptCb) as (
  p: string, s: Buffer, k: number, o: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>

describe('stored parameters', () => {
  // Read from the hash output itself.
  const stores: { name: string; hash: () => Promise<string>; read: (s: string) => { N: number; r: number; p: number } | null }[] = [
    {
      name: 'local member password',
      hash: () => hashPassword('a-password-nobody-holds'),
      read: (s) => {
        const parts = s.split('$')
        if (parts.length !== 6 || parts[0] !== 's2') return null
        return { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]) }
      },
    },
    {
      name: 'share-link password',
      hash: () => hashSharePassword('a-password-nobody-holds'),
      read: (s) => {
        const parsed = parseSharePassword(s)
        return parsed ? { N: parsed.N, r: parsed.r, p: parsed.p } : null
      },
    },
  ]

  for (const store of stores) {
    it(`the record ${store.name} writes states N>=2^17, r>=8, p>=1`, async () => {
      const stored = await store.hash()
      const params = store.read(stored)
      expect(params, `${store.name} should store its parameters`).not.toBeNull()
      expect(params!.N, 'N below the OWASP minimum').toBeGreaterThanOrEqual(OWASP_MIN_N)
      expect(params!.r).toBeGreaterThanOrEqual(OWASP_MIN_R)
      expect(params!.p).toBeGreaterThanOrEqual(OWASP_MIN_P)
    }, 30_000)
  }

  it('uses the same parameters in both stores', async () => {
    const member = (await hashPassword('x')).split('$')
    const share = parseSharePassword(await hashSharePassword('x'))!
    expect([Number(member[1]), Number(member[2]), Number(member[3])]).toEqual([share.N, share.r, share.p])
  }, 30_000)
})

describe('legacy records', () => {
  // The old share-link format: node's default parameters (N=2^14) and two fields.
  async function legacyRecord(password: string): Promise<string> {
    const salt = randomBytes(16)
    return `scrypt$${salt.toString('hex')}$${(await scryptRaw(password, salt, 32)).toString('hex')}`
  }

  it('verifies a legacy two-field share-link record', async () => {
    const stored = await legacyRecord('hunter2')
    expect(await verifySharePassword('hunter2', stored), 'the correct password still opens the link').toBe(true)
    expect(await verifySharePassword('wrong', stored), 'and a wrong one still does not').toBe(false)
  }, 30_000)

  it('flags legacy records for upgrade but not fresh ones', async () => {
    expect(needsSharePasswordRehash(await legacyRecord('hunter2'))).toBe(true)
    expect(needsSharePasswordRehash(await hashSharePassword('hunter2'))).toBe(false)
  }, 30_000)

  it('handles a below-minimum member record the same way', async () => {
    // Its format already stores N/r/p, so an old record simply has smaller values.
    const salt = randomBytes(16)
    const hash = await scryptWith('hunter2', salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
    const old = `s2$32768$8$1$${salt.toString('base64')}$${hash.toString('base64')}`
    expect(await verifyPassword('hunter2', old), 'verification reads the parameters FROM the record').toBe(true)
    expect(needsRehash(old), 'and the record is due an upgrade').toBe(true)
  }, 30_000)

  it('verifies with the stored parameters', async () => {
    // Parameters that are neither the legacy default nor the current constants.
    const salt = randomBytes(16)
    const N = 65536
    const derived = await scryptWith('hunter2', salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 })
    const stored = `scrypt$${N}$8$1$${salt.toString('hex')}$${derived.toString('hex')}`
    expect(await verifySharePassword('hunter2', stored)).toBe(true)
    expect(needsSharePasswordRehash(stored), 'and it is still below the floor, so it upgrades').toBe(true)
  }, 30_000)

  it('returns false for a malformed record instead of throwing', async () => {
    for (const bad of ['', 'garbage', 'scrypt$', 'scrypt$zz$zz', 'scrypt$0$8$1$aa$bb', 'scrypt$99999999$8$1$aa$bb', 's2$1$2$3$4$5']) {
      await expect(verifySharePassword('hunter2', bad)).resolves.toBe(false)
    }
    expect(await verifySharePassword('hunter2', null)).toBe(false)
  }, 30_000)
})
