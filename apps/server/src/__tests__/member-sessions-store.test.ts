// Member sessions are rows in Postgres, named by a hash of the cookie value. A revoked session
// never works again, and none survives the step after a restore.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, afterAll } from 'vitest'
import postgres, { type Sql } from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, registry } from '../db/index.js'
import {
  clearSessionDeletionPending, createSession, destroyAllTenantSessions, destroyMemberSessionByHandle, destroyMemberSessions,
  destroyOtherOwnSessions, destroySession, destroyUnsatisfiedSessions, endAllStoredSessions, purgeExpiredSessions,
  readSession, sessionHandle,
} from '../auth/session.js'
import { storedSession, storedSessionCount, whileDeletes } from './helpers/stored-sessions.js'

const valkey = new IORedis(TEST_VALKEY_URL)
const admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 2 })
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const HOUR = 3600_000
const subs: string[] = []
const person = (name: string) => { const s = `sessionstore-${name}-${STAMP}`; subs.push(s); return s }

afterAll(async () => {
  for (const s of subs) await destroyMemberSessions(T, s).catch(() => {})
  await admin.end(); await valkey.quit(); await pool.end()
}, 60_000)

describe('a stored session', () => {
  it('is read from the database alone', async () => {
    const sub = person('restart')
    const sid = await createSession({ tenantId: T, sub, door: 'federated', groups: ['g1'] })
    expect(await readSession(sid, pool)).toMatchObject({ tenantId: T, sub, door: 'federated', groups: ['g1'] })
  })

  it('keeps only a hash of the cookie value', async () => {
    const sid = await createSession({ tenantId: T, sub: person('hash') })
    const [row] = await admin<[{ dump: string }]>`
      SELECT s::text AS dump FROM member_sessions s WHERE id_hash = sha256(convert_to(${sid}, 'UTF8'))`
    expect(row, 'the row is addressed by the hash').toBeDefined()
    expect(row.dump).not.toContain(sid)
    expect(row.dump).not.toContain(Buffer.from(sid).toString('hex'))
    expect(await valkey.exists(`sess:${sid}`), 'and nothing is left in Valkey').toBe(0)
    expect(await readSession(row.dump.slice(1, 67), pool), 'the hash is not a cookie').toBeNull()
  })

  it('is invisible to the runtime role outside its workspace, except by its hash', async () => {
    const sub = person('rls')
    const sid = await createSession({ tenantId: T, sub })
    expect(await storedSessionCount(T, sub)).toBe(1)
    const bare = await pool`SELECT 1 FROM public.member_sessions WHERE sub = ${sub}`
    expect(bare).toHaveLength(0)
    const other = await pool.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', 'tenant_other', true)`
      await tx`DELETE FROM public.member_sessions WHERE sub = ${sub}`
      return tx`SELECT 1 FROM public.member_sessions WHERE sub = ${sub}`
    })
    expect(other).toHaveLength(0)
    expect(await readSession(sid, pool)).not.toBeNull()
  })

  it('ends at the idle limit and at the absolute limit', async () => {
    const idle = await createSession({ tenantId: T, sub: person('idle') })
    const old = await createSession({ tenantId: T, sub: person('absolute') })
    await admin`UPDATE member_sessions SET last_seen_at = now() - interval '7 days 1 minute' WHERE id_hash = sha256(convert_to(${idle}, 'UTF8'))`
    await admin`UPDATE member_sessions SET expires_at = now() - interval '1 second' WHERE id_hash = sha256(convert_to(${old}, 'UTF8'))`
    expect(await readSession(idle, pool)).toBeNull()
    expect(await readSession(old, pool)).toBeNull()
  })

  it('slides the idle window on use, at most once an hour', async () => {
    const sub = person('slide')
    const sid = await createSession({ tenantId: T, sub })
    const db = await acquireTenantDb((await registry.findById(T))!)
    const age = async () => {
      const [r] = await admin<[{ s: number }]>`
        SELECT extract(epoch FROM now() - last_seen_at)::float AS s FROM member_sessions WHERE id_hash = sha256(convert_to(${sid}, 'UTF8'))`
      return r.s
    }
    try {
      await admin`UPDATE member_sessions SET last_seen_at = now() - interval '30 minutes' WHERE sub = ${sub}`
      await readSession(sid, db.sql)
      expect(await age(), 'half an hour is not worth a write').toBeGreaterThan(1700)
      await admin`UPDATE member_sessions SET last_seen_at = now() - interval '2 hours' WHERE sub = ${sub}`
      await readSession(sid, db.sql)
      expect(await age()).toBeLessThan(60)
    } finally { await db.release() }
  })

  it('is deleted by the retention pass once it has ended, and not before', async () => {
    const sub = person('purge')
    const live = await createSession({ tenantId: T, sub })
    const ended = await createSession({ tenantId: T, sub })
    const idle = await createSession({ tenantId: T, sub })
    await admin`UPDATE member_sessions SET expires_at = now() - interval '1 second' WHERE id_hash = sha256(convert_to(${ended}, 'UTF8'))`
    await admin`UPDATE member_sessions SET last_seen_at = now() - interval '8 days' WHERE id_hash = sha256(convert_to(${idle}, 'UTF8'))`
    const db = await acquireTenantDb((await registry.findById(T))!)
    try { expect(await purgeExpiredSessions(db.sql)).toBeGreaterThanOrEqual(2) } finally { await db.release() }
    expect(await storedSession(live)).not.toBeNull()
    expect(await storedSession(ended)).toBeNull()
    expect(await storedSession(idle)).toBeNull()
  })
})

describe('a revoked session', () => {
  it('stays revoked, whichever way it was ended', async () => {
    const sub = person('revoked')
    const signedOut = await createSession({ tenantId: T, sub })
    await destroySession(signedOut)
    const elsewhere = await createSession({ tenantId: T, sub })
    const here = await createSession({ tenantId: T, sub })
    expect(await destroyOtherOwnSessions(T, sub, here)).toBe(1)
    for (const s of [signedOut, elsewhere]) expect(await readSession(s, pool)).toBeNull()
    expect(await readSession(here, pool)).not.toBeNull()
    await destroyMemberSessions(T, sub)
    expect(await readSession(here, pool)).toBeNull()
  })
})

describe('when the database cannot end a session', () => {
  const everyWay: [string, (sub: string, sid: string) => Promise<unknown>][] = [
    ['signing out', (_sub, sid) => destroySession(sid)],
    ['ending all of a member', (sub) => destroyMemberSessions(T, sub)],
    ['signing out the others', (sub) => destroyOtherOwnSessions(T, sub, '')],
    ['ending one by its handle', (sub, sid) => destroyMemberSessionByHandle(T, sub, sessionHandle(sid), '')],
    ['ending those a policy refuses', (sub) => destroyUnsatisfiedSessions(T, [sub])],
    ['ending all of a workspace', (sub) => destroyAllTenantSessions(T, [sub])],
    ['the step after a restore', () => endAllStoredSessions()],
  ]
  it.each(everyWay)('%s fails for its caller', async (_name, end) => {
    const sub = person('refused')
    const sid = await createSession({ tenantId: T, sub })
    await whileDeletes(admin, 'fails', sub, async () => {
      await expect(end(sub, sid)).rejects.toThrow('session delete refused')
    })
    expect(await readSession(sid, pool), 'the session is still there, as reported').not.toBeNull()
  })

  const together: [string, (sub: string, tx: Sql) => Promise<unknown>][] = [
    ['ending all of a member', (sub, tx) => destroyMemberSessions(T, sub, { within: tx })],
    ['signing out the others', (sub, tx) => destroyOtherOwnSessions(T, sub, '', tx)],
    ['ending those a policy refuses', (sub, tx) => destroyUnsatisfiedSessions(T, [sub], undefined, tx)],
  ]
  it.each(together)('%s is undone with the change it belongs to', async (_name, end) => {
    const sub = person('undone')
    const sid = await createSession({ tenantId: T, sub })
    const db = await acquireTenantDb((await registry.findById(T))!)
    try {
      await expect(db.tx(async (tx) => {
        await end(sub, tx)
        throw new Error('the change was refused')
      })).rejects.toThrow('the change was refused')
      expect(await readSession(sid, pool)).not.toBeNull()
      await db.tx((tx) => end(sub, tx))
      expect(await readSession(sid, pool)).toBeNull()
    } finally { await db.release() }
  })

  it('counts only the sessions that were deleted', async () => {
    const sub = person('counted')
    await createSession({ tenantId: T, sub })
    await createSession({ tenantId: T, sub })
    expect(await whileDeletes(admin, 'skips', sub, () => destroyUnsatisfiedSessions(T, [sub]))).toBe(1)
    expect(await storedSessionCount(T, sub)).toBe(1)
  })
})

describe('after a restore', () => {
  it('no stored session of any workspace is left', async () => {
    const sub = person('restore')
    const sid = await createSession({ tenantId: T, sub })
    const [other] = await admin<[{ id: string }?]>`SELECT id FROM tenants WHERE id <> ${T} LIMIT 1`
    const theirs = other && await createSession({ tenantId: other.id, sub })
    expect(await endAllStoredSessions()).toBeGreaterThanOrEqual(1)
    expect(await readSession(sid, pool)).toBeNull()
    if (theirs) expect(await readSession(theirs, pool)).toBeNull()
    expect((await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM member_sessions`)[0].n).toBe(0)
  })
})

describe('a session of a release that kept them in Valkey', () => {
  it('is not accepted', async () => {
    const sid = `old-${STAMP}`
    const now = Date.now()
    await valkey.set(`sess:${sid}`, JSON.stringify({
      tenantId: T, sub: person('old'), email: null, role: 'member', groups: [], createdAt: now, absExpiry: now + HOUR,
    }), 'EX', 60)
    expect(await readSession(sid, pool)).toBeNull()
    await valkey.del(`sess:${sid}`)
  })
})

describe('the account-deletion hold', () => {
  it('is lifted from the session', async () => {
    const sid = await createSession({ tenantId: T, sub: person('hold'), deletionPending: true })
    const db = await acquireTenantDb((await registry.findById(T))!)
    try {
      expect((await readSession(sid, db.sql))!.deletionPending).toBe(true)
      await clearSessionDeletionPending(sid, db.sql)
      expect((await readSession(sid, db.sql))!.deletionPending).toBeUndefined()
    } finally { await db.release() }
  })
})
