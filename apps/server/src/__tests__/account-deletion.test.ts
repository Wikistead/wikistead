// Only the person themself, after re-authenticating, can schedule deletion. No route takes a subject.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.setConfig({ testTimeout: 60_000 })
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { SESSION_COOKIE, createSession, readSession } from '../auth/session.js'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { createApiKey } from '../routes/api-keys.js'
import { createSpace } from '../routes/spaces.js'
import { acquireTenantDb, registry } from '../db/index.js'
import { ACCOUNT_DELETION_GRACE_DAYS, scheduleAccountDeletion } from '../auth/account-deletion.js'
import { runAccountErasurePass, replayErasureJournal, type ErasureJobDeps } from '../auth/account-erasure-job.js'
import {
  listJournal, memberIdHash, newJournalEntry, writeJournalEntry, ERASURE_JOURNAL_PREFIX,
} from '../auth/erasure-journal.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { ensureMembers } from './helpers/membership.js'
import { storedSession } from './helpers/stored-sessions.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const PASSWORD = 'correct horse battery staple'

let app: FastifyInstance
let valkey: IORedis
let A: PrivateTenant, B: PrivateTenant, S: PrivateTenant, L: PrivateTenant

const asTenant = (p: PrivateTenant): Tenant => ({ id: p.id, slug: p.slug, plan: 'business', isolation: 'logical', seatQuantity: null })
// In-memory stand-in for the journal's object store, also installed on the app so the cancel route
// reads the same store.
const objects = new Map<string, Uint8Array>()
const memStorage = {
  putObject: async (key: string, bytes: Uint8Array) => { objects.set(key, bytes) },
  getObject: async (key: string) => { const b = objects.get(key); if (!b) throw new Error(`no such key ${key}`); return b },
  deleteObject: async (key: string) => { objects.delete(key) },
  listObjects: async (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix)),
}
const deps = (): ErasureJobDeps => ({ fga: fgaClient, searchDriver: app.searchDriver, storage: app.storageDriver })
const quiet = () => {}

interface Person { sub: string; identifier: string; name: string }
const person = (n: string): Person => ({ sub: `wlocal_acctdel-${n}-${STAMP}`, identifier: `acctdel-${n}-${STAMP}@mail.test`, name: `Person ${n} ${STAMP}` })

async function enrol(t: PrivateTenant, p: Person, role: 'member' | 'admin' = 'member'): Promise<void> {
  const db = await acquireTenantDb(asTenant(t))
  try {
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: t.id, plan: 'business', seatQuantity: null }, { sub: p.sub, email: p.identifier, name: p.name }, role, 'invite', 'local'))
    await db.sql`UPDATE members SET display_name = ${p.name} WHERE sub = ${p.sub}`
    await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                 VALUES (${t.id}, ${p.sub}, ${`${t.slug}-${p.identifier}`}, ${await hashPassword(PASSWORD)})`
  } finally { await db.release() }
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'].join(';') : String(res.headers['set-cookie'] ?? '')
  const m = raw.match(new RegExp(`${SESSION_COOKIE}=[^;]+`))
  if (!m) throw new Error('no session cookie in response')
  return m[0]
}

async function signIn(t: PrivateTenant, p: Person): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/local/login', headers: { host: t.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, payload: { identifier: `${t.slug}-${p.identifier}`, password: PASSWORD } })
  expect(res.statusCode, `password sign-in: ${res.body}`).toBe(200)
  return cookieOf(res)
}

const call = (t: PrivateTenant, method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) =>
  app.inject({ method, url: headers.authorization?.startsWith('Bearer wks_') ? `/v1${url}` : url, headers: { host: t.H.host, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, payload: body === undefined ? undefined : JSON.stringify(body) })

// The re-authentication lockout counts every refused proof. Reset it so reruns start clean.
const clearLockout = async (t: PrivateTenant, sub: string) => {
  await valkey.del(`factor:try:${t.id}:${sub}`, `factor:lock:${t.id}:${sub}`)
}

const requestRow = async (t: PrivateTenant, sub: string) =>
  (await admin<{ id: string; deletion_requested_at: Date | null; deletion_due_at: Date | null }[]>`
    SELECT id, deletion_requested_at, deletion_due_at FROM members WHERE tenant_id = ${t.id} AND sub = ${sub}`)[0]

const resetRequest = (t: PrivateTenant, sub: string) =>
  admin`UPDATE members SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE tenant_id = ${t.id} AND sub = ${sub}`

const makeDue = (t: PrivateTenant, sub: string) =>
  admin`UPDATE members SET deletion_requested_at = now() - interval '31 days', deletion_due_at = now() - interval '1 minute' WHERE tenant_id = ${t.id} AND sub = ${sub}`

// The people. A has P (requests), C (colleague), X (scheduled for later), Y (never scheduled), Z (the
// concurrency case), R (the replay case). B: P again (same subject, another workspace). S: Q alone.
// L: Q2 the last admin, with M a plain member.
const P = person('p'), C = person('c'), X = person('x'), Y = person('y'), Z = person('z'), R = person('r')
const Q = person('q'), Q2 = person('q2'), M = person('m')

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  Object.assign(app.storageDriver, memStorage)
  valkey = new IORedis(TEST_VALKEY_URL)
  A = await privateTenant(admin, 'tacctdela')
  B = await privateTenant(admin, 'tacctdelb')
  S = await privateTenant(admin, 'tacctdels')
  L = await privateTenant(admin, 'tacctdell')
  for (const p of [P, C, X, Y, Z, R]) await enrol(A, p)
  await enrol(B, P)
  // S: dev-user's seat is removed so Q is the only member.
  await enrol(S, Q, 'admin')
  await admin`DELETE FROM members WHERE tenant_id = ${S.id} AND sub = 'dev-user'`
  // L: Q2 is the last administrator (dev-user is demoted), M is a colleague.
  await enrol(L, Q2, 'admin')
  await enrol(L, M)
  await admin`UPDATE members SET role = 'member' WHERE tenant_id = ${L.id} AND sub = 'dev-user'`
  await deleteTuples(fgaClient, [{ user: 'user:dev-user', relation: 'admin', object: `tenant:${L.id}` }]).catch(() => {})
}, 60_000)

afterAll(async () => {
  for (const t of [A, B, S, L]) {
    for (const key of await app.storageDriver.listObjects(`${ERASURE_JOURNAL_PREFIX}${t.id}/`)) await app.storageDriver.deleteObject(key).catch(() => {})
    await admin`UPDATE tenants SET deleted_at = NULL, deletion_requested_by = NULL WHERE id = ${t.id}`.catch(() => {})
    registry.forget(t as never)
  }
  await admin`DELETE FROM member_erasures WHERE tenant_id IN (${A.id}, ${B.id}, ${S.id}, ${L.id})`.catch(() => {})
  await admin`DELETE FROM email_outbox WHERE tenant_id IN (${A.id}, ${B.id}, ${S.id}, ${L.id})`.catch(() => {})
  for (const t of [A, B, S, L]) await t.dispose().catch(() => {})
  await valkey.quit(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('who can request a deletion', () => {
  it('a session alone or a wrong password gets 401 reauth_required and schedules nothing', async () => {
    await clearLockout(A, C.sub)
    const cookie = await signIn(A, C)
    const bare = await call(A, 'POST', '/me/deletion', { cookie }, {})
    expect(bare.statusCode).toBe(401)
    expect(bare.json().code).toBe('reauth_required')
    const wrong = await call(A, 'POST', '/me/deletion', { cookie }, { password: 'not the password' })
    expect(wrong.statusCode).toBe(401)
    expect((await requestRow(A, C.sub))!.deletion_requested_at).toBeNull()
  })

  it("refuses an administrator, a guest and an API key, and ignores a named subject", async () => {
    await clearLockout(A, 'dev-user')
    // The admin passes P's subject everywhere. The route ignores it and refuses dev-user itself.
    const asAdmin = await call(A, 'POST', `/me/deletion?sub=${encodeURIComponent(P.sub)}`, { authorization: A.AUTH.authorization }, { sub: P.sub, member: P.sub, password: PASSWORD })
    expect(asAdmin.statusCode).toBe(401)
    expect((await requestRow(A, P.sub))!.deletion_requested_at).toBeNull()
    expect((await requestRow(A, 'dev-user'))!.deletion_requested_at).toBeNull()

    const guest = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 600 }, {
      tenantId: A.id, shareLinkId: '00000000-0000-0000-0000-00000000de1e', resource: { type: 'page', id: '00000000-0000-0000-0000-00000000de1e' },
      capability: 'edit', anonId: 'anon:00000000de1e',
    })
    for (const method of ['GET', 'POST', 'DELETE'] as const) {
      const r = await call(A, method, '/me/deletion', { authorization: `Bearer ${guest}` }, method === 'POST' ? { password: PASSWORD } : undefined)
      expect(r.statusCode, `guest ${method}`).toBe(401)
    }

    // An API key is refused even with the right password.
    const db = await acquireTenantDb(asTenant(A))
    try {
      const key = (await createApiKey(db, { tenantId: A.id, plan: 'business', ownerUserId: P.sub, name: 'acctdel-key', scope: 'write' })).plaintext
      const r = await call(A, 'POST', '/me/deletion', { authorization: `Bearer ${key}` }, { password: PASSWORD })
      expect(r.statusCode).toBe(403)
      expect(r.json().code).toBe('session_only')
    } finally { await db.release() }
    expect((await requestRow(A, P.sub))!.deletion_requested_at).toBeNull()
  })
})

describe('the request, the hold and the cancel', () => {
  let cookieB = ''
  it('schedules deletion in 30 days and ends the person\'s sessions in this workspace', async () => {
    cookieB = await signIn(B, P)
    const cookie = await signIn(A, P)
    const second = await signIn(A, P)
    const res = await call(A, 'POST', '/me/deletion', { cookie }, { password: PASSWORD })
    expect(res.statusCode, res.body).toBe(202)
    const body = res.json()
    expect(body.scheduled).toBe(true)
    const row = (await requestRow(A, P.sub))!
    expect(row.deletion_requested_at).not.toBeNull()
    const days = (row.deletion_due_at!.getTime() - row.deletion_requested_at!.getTime()) / 86_400_000
    expect(days).toBeCloseTo(ACCOUNT_DELETION_GRACE_DAYS, 5)
    expect(body.purgeAfter).toBe(row.deletion_due_at!.toISOString())
    const mails = await admin<{ class: string }[]>`SELECT class FROM email_outbox WHERE tenant_id = ${A.id} AND member_sub = ${P.sub}`
    expect(mails.map((m) => m.class)).toContain('account_deletion_scheduled')
    const keys = await admin<{ revoked_at: Date | null }[]>`SELECT revoked_at FROM api_keys WHERE tenant_id = ${A.id} AND owner_user_id = ${P.sub}`
    expect(keys.length, 'the key the previous test issued').toBeGreaterThan(0)
    expect(keys.every((k) => k.revoked_at !== null), 'API keys are revoked at request').toBe(true)
    // Both of P's sessions in A are gone, this one included. Their session in B survives.
    for (const c of [cookie, second]) expect(await readSession(c.split('=')[1]!, pool)).toBeNull()
    expect(await readSession(cookieB.split('=')[1]!, pool)).not.toBeNull()
    // A second request is refused and does not move the due date.
    const again = await call(A, 'POST', '/me/deletion', { cookie: await signIn(A, P) }, { password: PASSWORD })
    expect(again.statusCode).toBe(403)
    expect(again.json().code).toBe('account_deletion_scheduled')
    const db = await acquireTenantDb(asTenant(A))
    try { expect(await scheduleAccountDeletion(db, asTenant(A), P.sub)).toBeNull() } finally { await db.release() }
    expect((await requestRow(A, P.sub))!.deletion_due_at!.getTime()).toBe(row.deletion_due_at!.getTime())
  })

  it('hides the request from another workspace and leaves the subject there untouched', async () => {
    const seen = await call(B, 'GET', '/me/deletion', { cookie: cookieB })
    expect(seen.statusCode).toBe(200)
    expect(seen.json().scheduled).toBe(false)
    const cancel = await call(B, 'DELETE', '/me/deletion', { cookie: cookieB })
    expect(cancel.statusCode).toBe(409)
    expect((await requestRow(A, P.sub))!.deletion_requested_at).not.toBeNull()
    expect((await requestRow(B, P.sub))!.deletion_requested_at).toBeNull()
    // B's session is not held: B is a normal workspace for P.
    expect((await call(B, 'GET', '/spaces', { cookie: cookieB })).statusCode).toBe(200)
  })

  it('does not let a colleague cancel it', async () => {
    const r = await call(A, 'DELETE', `/me/deletion?sub=${encodeURIComponent(P.sub)}`, { cookie: await signIn(A, C) })
    expect(r.statusCode).toBe(409)
    expect((await requestRow(A, P.sub))!.deletion_requested_at).not.toBeNull()
  })

  it('holds a session signed in during the grace period until the request is cancelled', async () => {
    const cookie = await signIn(A, P)
    const me = await call(A, 'GET', '/auth/me', { cookie })
    expect(me.statusCode).toBe(200)
    expect(me.json().deletionScheduledFor).toBe((await requestRow(A, P.sub))!.deletion_due_at!.toISOString())
    const held = await call(A, 'GET', '/spaces', { cookie })
    expect(held.statusCode).toBe(403)
    expect(held.json().code).toBe('account_deletion_scheduled')
    expect((await call(A, 'POST', '/auth/collab-token', { cookie })).statusCode).toBe(403)
    expect((await call(A, 'GET', '/me/deletion', { cookie })).json().scheduled).toBe(true)

    const keep = await call(A, 'DELETE', '/me/deletion', { cookie })
    expect(keep.statusCode).toBe(200)
    expect((await requestRow(A, P.sub))!.deletion_requested_at).toBeNull()
    expect((await call(A, 'GET', '/spaces', { cookie })).statusCode).toBe(200)
    expect((await call(A, 'GET', '/auth/me', { cookie })).json().deletionScheduledFor).toBeNull()
    expect((await readSession(cookie.split('=')[1]!, pool))!.deletionPending).toBeUndefined()
  })

  it('releases a held session when the request is cancelled elsewhere', async () => {
    await admin`UPDATE members SET deletion_requested_at = now(), deletion_due_at = now() + interval '30 days' WHERE tenant_id = ${A.id} AND sub = ${C.sub}`
    const cookie = await signIn(A, C)
    expect((await call(A, 'GET', '/spaces', { cookie })).statusCode).toBe(403)
    await resetRequest(A, C.sub)
    expect((await call(A, 'GET', '/spaces', { cookie })).statusCode).toBe(200)
  })
})

describe('sole administrator and sole member', () => {
  it('refuses the last administrator of a workspace with other members', async () => {
    const r = await call(L, 'POST', '/me/deletion', { cookie: await signIn(L, Q2) }, { password: PASSWORD })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('sole_admin')
    expect((await requestRow(L, Q2.sub))!.deletion_requested_at).toBeNull()
  })

  it('refuses the only member unless the workspace is deleted too', async () => {
    const cookie = await signIn(S, Q)
    const alone = await call(S, 'POST', '/me/deletion', { cookie }, { password: PASSWORD })
    expect(alone.statusCode).toBe(409)
    expect(alone.json().code).toBe('sole_member')
    const typo = await call(S, 'POST', '/me/deletion', { cookie }, { password: PASSWORD, deleteWorkspace: true, confirmSlug: 'nope' })
    expect(typo.statusCode).toBe(400)
    expect((await requestRow(S, Q.sub))!.deletion_requested_at).toBeNull()
    const both = await call(S, 'POST', '/me/deletion', { cookie }, { password: PASSWORD, deleteWorkspace: true, confirmSlug: S.slug })
    expect(both.statusCode, both.body).toBe(202)
    expect((await requestRow(S, Q.sub))!.deletion_requested_at).not.toBeNull()
    const [t] = await admin<{ deleted_at: Date | null }[]>`SELECT deleted_at FROM tenants WHERE id = ${S.id}`
    expect(t!.deleted_at).not.toBeNull()
  })

  it('keeps the request and retries tomorrow when a guard fails at deletion time', async () => {
    await makeDue(L, Q2.sub)
    const r = await runAccountErasurePass(deps(), { tenantIds: [L.id], log: quiet })
    expect(r.blocked).toBe(1)
    expect(r.erased).toBe(0)
    const row = (await requestRow(L, Q2.sub))!
    expect(row, 'still a member').toBeDefined()
    expect(row.deletion_due_at!.getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000)
    const mails = await admin<{ class: string }[]>`SELECT class FROM email_outbox WHERE tenant_id = ${L.id} AND member_sub = ${Q2.sub}`
    expect(mails.map((m) => m.class)).toContain('account_deletion_blocked_sole_admin')
    expect((await listJournal(app.storageDriver, { tenantId: L.id })).entries).toHaveLength(0)
  })
})

describe('the hard-delete job', () => {
  it('erases only due requests, journals each once, and is idempotent', async () => {
    await makeDue(A, P.sub)
    await admin`UPDATE members SET deletion_requested_at = now(), deletion_due_at = now() + interval '10 days' WHERE tenant_id = ${A.id} AND sub = ${X.sub}`
    const pId = (await requestRow(A, P.sub))!.id
    const before = (await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM member_erasures WHERE tenant_id = ${A.id}`)[0]!.n

    const first = await runAccountErasurePass(deps(), { tenantIds: [A.id], log: quiet })
    expect(first.erased).toBe(1)
    expect(await requestRow(A, P.sub), 'P is gone').toBeUndefined()
    expect(await requestRow(A, X.sub), 'X is not due yet').toBeDefined()
    expect(await requestRow(A, Y.sub), 'Y never asked').toBeDefined()
    expect(await requestRow(B, P.sub), 'the same subject in B is untouched').toBeDefined()

    const journal = (await listJournal(app.storageDriver, { tenantId: A.id })).entries
    expect(journal).toHaveLength(1)
    expect(journal[0]!.entry.memberIdHash).toBe(memberIdHash(A.id, pId))
    // The erasure used the journal's tombstone, so a replay reproduces the same "Deleted user".
    const [audit] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM member_erasures WHERE tenant_id = ${A.id}`
    expect(audit!.n).toBe(before + 1)

    const second = await runAccountErasurePass(deps(), { tenantIds: [A.id], log: quiet })
    expect(second.erased).toBe(0)
    expect((await listJournal(app.storageDriver, { tenantId: A.id })).entries).toHaveLength(1)
    expect((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM member_erasures WHERE tenant_id = ${A.id}`)[0]!.n).toBe(before + 1)
  })

  it('deletes the expired sessions of the workspace, and only those', async () => {
    const sub = `acctdel-expired-${STAMP}`
    const [live, ended] = [await createSession({ tenantId: A.id, sub }), await createSession({ tenantId: A.id, sub })]
    await admin`UPDATE member_sessions SET expires_at = now() - interval '1 second' WHERE id_hash = sha256(convert_to(${ended}, 'UTF8'))`
    const r = await runAccountErasurePass(deps(), { tenantIds: [A.id], log: quiet })
    expect(r.sessionsPurged).toBeGreaterThanOrEqual(1)
    expect(await storedSession(live)).not.toBeNull()
    expect(await storedSession(ended)).toBeNull()
  })

  it('erases a due person once when two passes run at the same time', async () => {
    await makeDue(A, Z.sub)
    const before = (await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM member_erasures WHERE tenant_id = ${A.id}`)[0]!.n
    const [r1, r2] = await Promise.all([
      runAccountErasurePass(deps(), { tenantIds: [A.id], log: quiet }),
      runAccountErasurePass(deps(), { tenantIds: [A.id], log: quiet }),
    ])
    expect(r1.erased + r2.erased).toBe(1)
    expect(r1.failed + r2.failed).toBe(0)
    expect(await requestRow(A, Z.sub)).toBeUndefined()
    expect((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM member_erasures WHERE tenant_id = ${A.id}`)[0]!.n).toBe(before + 1)
    expect((await listJournal(app.storageDriver, { tenantId: A.id })).entries).toHaveLength(2)
  })

  it('removes the journal entry when the request is cancelled', async () => {
    const xId = (await requestRow(A, X.sub))!.id
    await writeJournalEntry(app.storageDriver, newJournalEntry({ tenantId: A.id, tombstone: `wdel_${randomUUID()}`, memberId: xId }))
    const hash = memberIdHash(A.id, xId)
    expect((await listJournal(app.storageDriver, { tenantId: A.id })).entries.some((e) => e.entry.memberIdHash === hash)).toBe(true)
    const keep = await call(A, 'DELETE', '/me/deletion', { cookie: await signIn(A, X) })
    expect(keep.statusCode).toBe(200)
    expect((await listJournal(app.storageDriver, { tenantId: A.id })).entries.some((e) => e.entry.memberIdHash === hash)).toBe(false)
  })
})

describe('the erasure journal after a restore', () => {
  it('re-erases a restored member with the same tombstone, once', async () => {
    // R is erased by the job. Then a "restore" brings back R's member row (same internal id, as a
    // backup holds it), R's authorship on a page, and R's membership tuple.
    const rRow = (await requestRow(A, R.sub))!
    const dbA = await acquireTenantDb(asTenant(A))
    const space = await createSpace(dbA, fgaClient, { tenantId: A.id, userId: 'dev-user', name: `acctdel-shared-${STAMP}`, plan: 'business' }).finally(() => dbA.release())
    await makeDue(A, R.sub)
    const since = new Date(Date.now() - 1000)
    expect((await runAccountErasurePass(deps(), { tenantIds: [A.id], log: quiet })).erased).toBe(1)
    const entry = (await listJournal(app.storageDriver, { tenantId: A.id })).entries.find((e) => e.entry.memberIdHash === memberIdHash(A.id, rRow.id))!
    expect(entry).toBeDefined()

    await admin`INSERT INTO members (id, tenant_id, sub, email, display_name, role) VALUES (${rRow.id}, ${A.id}, ${R.sub}, ${R.identifier}, ${R.name}, 'member')`
    await ensureMembers(A.id, [R.sub])
    // Published shared content: the workspace keeps it, so the replay must rewrite its authorship.
    const [{ id: pageId }] = await admin<{ id: string }[]>`
      INSERT INTO pages (tenant_id, space_id, title, created_by, updated_by, published_at, published_md)
      VALUES (${A.id}, ${space.id}, ${`acctdel-r-${STAMP}`}, ${R.sub}, ${R.sub}, now(), 'body') RETURNING id`

    const replay = await replayErasureJournal(deps(), { since, log: quiet })
    expect(replay.failures).toEqual([])
    expect(replay.reErased).toBe(1)
    expect(await requestRow(A, R.sub), 'the restored member is erased again').toBeUndefined()
    const [pg] = await admin<{ created_by: string; updated_by: string }[]>`SELECT created_by, updated_by FROM pages WHERE id = ${pageId}`
    expect(pg, 'the shared page is kept').toBeDefined()
    expect(pg!.created_by).toBe(entry.entry.tombstone)
    expect(pg!.updated_by).toBe(entry.entry.tombstone)

    const again = await replayErasureJournal(deps(), { since, log: quiet })
    expect(again.reErased).toBe(0)
    expect(again.failures).toEqual([])
    expect(again.absent).toBeGreaterThanOrEqual(1)
  })

  it('stores no subject, email or name in the journal', async () => {
    const raw: string[] = []
    for (const key of await app.storageDriver.listObjects(`${ERASURE_JOURNAL_PREFIX}${A.id}/`)) {
      raw.push(key, new TextDecoder().decode(await app.storageDriver.getObject(key)))
    }
    expect(raw.length, 'the walk read the entries this file wrote').toBeGreaterThanOrEqual(6)
    for (const p of [P, Z, R]) {
      for (const text of raw) {
        expect(text).not.toContain(p.sub)
        expect(text).not.toContain(p.identifier)
        expect(text).not.toContain(p.name)
      }
    }
    for (const { entry } of (await listJournal(app.storageDriver, { tenantId: A.id })).entries) {
      expect(Object.keys(entry).sort()).toEqual(['at', 'memberIdHash', 'tenantId', 'tombstone', 'v'])
    }
  })
})
