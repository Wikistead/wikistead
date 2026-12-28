// A boolean would hide whether a federated session is out of scope or unsatisfied. A session without the
// field reads as `local`, so such a session cannot bypass a later requirement.
import { pool } from '../db/pool.js'
import { describe, it, expect, afterAll } from 'vitest'
import { createSession, destroySession, readSession, doorOf, type SessionData } from '../auth/session.js'

const T = 'tenant_dev'
const STAMP = Date.now().toString(36)

afterAll(async () => { await pool.end() })

describe('recording the sign-in method', () => {
  it('round-trips every value', async () => {
    for (const door of ['local', 'local+factor', 'federated', 'operator'] as const) {
      const sid = await createSession({ tenantId: T, sub: `signinmethod-${door}-${STAMP}`, door })
      const s = await readSession(sid, pool)
      expect(s, `${door} session exists`).toBeTruthy()
      expect(doorOf(s as SessionData), `${door} survives the round trip`).toBe(door)
      await destroySession(sid)
    }
  }, 60_000)

  it('reads a session without the field as local', async () => {
    const sid = await createSession({ tenantId: T, sub: `signinmethod-none-${STAMP}` })
    const s = await readSession(sid, pool)
    expect(s, 'the session loads').toBeTruthy()
    expect((s as SessionData).door, 'and it carries no door of its own').toBeUndefined()
    expect(doorOf(s as SessionData), 'read as the unsatisfied end').toBe('local')
    await destroySession(sid)
  }, 60_000)
})
