// A boolean would hide whether a federated session is out of scope or unsatisfied. A session without the
// field reads as `local`, so an old cookie cannot bypass a later requirement.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import IORedis from 'ioredis'
import { createSession, readSession, doorOf, type SessionData } from '../auth/session.js'

const valkey = new IORedis(TEST_VALKEY_URL)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)

beforeAll(async () => { /* valkey connects lazily */ })
afterAll(async () => { await valkey.quit() })

describe('recording the sign-in method', () => {
  it('round-trips every value', async () => {
    for (const door of ['local', 'local+factor', 'federated', 'operator'] as const) {
      const sid = await createSession(valkey, { tenantId: T, sub: `signinmethod-${door}-${STAMP}`, door })
      const s = await readSession(valkey, sid)
      expect(s, `${door} session exists`).toBeTruthy()
      expect(doorOf(s as SessionData), `${door} survives the round trip`).toBe(door)
      await valkey.del(`sess:${sid}`)
    }
  }, 60_000)

  it('reads a session without the field as local', async () => {
    // Written in the old shape, with no `door` key.
    const sid = `signinmethod-legacy-${STAMP}`
    const now = Date.now()
    await valkey.set(`sess:${sid}`, JSON.stringify({
      tenantId: T, sub: 'signinmethod-legacy', email: null, role: 'member', groups: [],
      createdAt: now, absExpiry: now + 86_400_000,
    }), 'EX', 300)
    const s = await readSession(valkey, sid)
    expect(s, 'old session should load').toBeTruthy()
    expect((s as SessionData).door, 'and it carries no door of its own').toBeUndefined()
    expect(doorOf(s as SessionData), 'read as the unsatisfied end').toBe('local')
    await valkey.del(`sess:${sid}`)
  }, 60_000)
})
