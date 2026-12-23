import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'

vi.setConfig({ testTimeout: 60_000 })
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { fgaClient } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { acquireTenantDb, registry } from '../db/index.js'
import { runAccountErasurePass, type ErasureJobDeps } from '../auth/account-erasure-job.js'
import {
  registerAccountDeletionGuard, registerBeforeErasureHook, registerAccountDeletionCancelledHook, resetAccountDeletionHooks,
} from '../auth/account-deletion-hooks.js'
import { ERASURE_JOURNAL_PREFIX } from '../auth/erasure-journal.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const PASSWORD = 'correct horse battery staple orchid'

let app: FastifyInstance
let valkey: IORedis
let A: PrivateTenant

const asTenant = (p: PrivateTenant): Tenant => ({ id: p.id, slug: p.slug, plan: 'business', isolation: 'logical', seatQuantity: null })
const objects = new Map<string, Uint8Array>()
const memStorage = {
  putObject: async (key: string, bytes: Uint8Array) => { objects.set(key, bytes) },
  getObject: async (key: string) => { const b = objects.get(key); if (!b) throw new Error(`no such key ${key}`); return b },
  deleteObject: async (key: string) => { objects.delete(key) },
  listObjects: async (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix)),
}
const deps = (): ErasureJobDeps => ({ fga: fgaClient, valkey, searchDriver: app.searchDriver, storage: app.storageDriver })

interface Person { sub: string; identifier: string; name: string }
const person = (n: string): Person => ({ sub: `wlocal_delhooks-${n}-${STAMP}`, identifier: `p1697-${n}-${STAMP}@mail.test`, name: `Person ${n} ${STAMP}` })

async function enrol(t: PrivateTenant, p: Person): Promise<void> {
  const db = await acquireTenantDb(asTenant(t))
  try {
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: t.id, plan: 'business', seatQuantity: null }, { sub: p.sub, email: p.identifier, name: p.name }, 'member', 'invite', 'local'))
    await db.sql`UPDATE members SET display_name = ${p.name} WHERE sub = ${p.sub}`
    await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                 VALUES (${t.id}, ${p.sub}, ${`${t.slug}-${p.identifier}`}, ${await hashPassword(PASSWORD)})`
  } finally { await db.release() }
}

async function signIn(t: PrivateTenant, p: Person): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/local/login', headers: { host: t.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, payload: { identifier: `${t.slug}-${p.identifier}`, password: PASSWORD } })
  expect(res.statusCode, `password sign-in: ${res.body}`).toBe(200)
  const raw = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'].join(';') : String(res.headers['set-cookie'] ?? '')
  return raw.match(new RegExp(`${SESSION_COOKIE}=[^;]+`))![0]
}

const call = (t: PrivateTenant, method: 'POST' | 'DELETE', url: string, cookie: string, body?: unknown) =>
  app.inject({ method, url, headers: { host: t.H.host, cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, payload: body === undefined ? undefined : JSON.stringify(body) })

const requestRow = async (sub: string) =>
  (await admin<{ deletion_requested_at: Date | null }[]>`SELECT deletion_requested_at FROM members WHERE tenant_id = ${A.id} AND sub = ${sub}`)[0]
const makeDue = (sub: string) =>
  admin`UPDATE members SET deletion_requested_at = now() - interval '31 days', deletion_due_at = now() - interval '1 minute' WHERE tenant_id = ${A.id} AND sub = ${sub}`
const seatQuantity = async () => (await admin<{ seat_quantity: number | null }[]>`SELECT seat_quantity FROM tenants WHERE id = ${A.id}`)[0]!.seat_quantity

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  Object.assign(app.storageDriver, memStorage)
  valkey = new IORedis(TEST_VALKEY_URL)
  A = await privateTenant(admin, 'tdelhooksa')
  await admin`UPDATE tenants SET seat_quantity = 9 WHERE id = ${A.id}`
}, 60_000)

afterEach(() => { resetAccountDeletionHooks() })

afterAll(async () => {
  for (const key of await app.storageDriver.listObjects(`${ERASURE_JOURNAL_PREFIX}${A.id}/`)) await app.storageDriver.deleteObject(key).catch(() => {})
  registry.forget(A as never)
  await admin`DELETE FROM member_erasures WHERE tenant_id = ${A.id}`.catch(() => {})
  await admin`DELETE FROM email_outbox WHERE tenant_id = ${A.id}`.catch(() => {})
  await A.dispose().catch(() => {})
  await valkey.quit(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('the directory guard hook', () => {
  it('POST /me/deletion and POST /me/leave answer 409 managed_by_directory and write nothing', async () => {
    const D = person('dir'); await enrol(A, D)
    const asked: string[] = []
    registerAccountDeletionGuard(async (_sql, sub) => { asked.push(sub); return sub === D.sub ? 'managed_by_directory' : null })
    const cookie = await signIn(A, D)
    const del = await call(A, 'POST', '/me/deletion', cookie, { password: PASSWORD })
    expect(del.statusCode, del.body).toBe(409)
    expect(del.json().code).toBe('managed_by_directory')
    expect((await requestRow(D.sub))!.deletion_requested_at).toBeNull()
    const leave = await call(A, 'POST', '/me/leave', cookie)
    expect(leave.statusCode, leave.body).toBe(409)
    expect(leave.json().code).toBe('managed_by_directory')
    expect(await requestRow(D.sub)).toBeDefined()
    expect(asked).toEqual([D.sub, D.sub])
  })

  it('without the hook, the same person schedules deletion normally', async () => {
    const N = person('nodir'); await enrol(A, N)
    const res = await call(A, 'POST', '/me/deletion', await signIn(A, N), { password: PASSWORD })
    expect(res.statusCode, res.body).toBe(202)
    expect((await requestRow(N.sub))!.deletion_requested_at).not.toBeNull()
  })

  it('at hard delete, withdraws the request for a directory-managed membership', async () => {
    const W = person('withdraw'); await enrol(A, W); await makeDue(W.sub)
    registerAccountDeletionGuard(async (_sql, sub) => (sub === W.sub ? 'managed_by_directory' : null))
    await runAccountErasurePass(deps(), { tenantIds: [A.id], log: () => {} })
    expect(await requestRow(W.sub)).toEqual({ deletion_requested_at: null })
  })
})

describe('the before-erase hook', () => {
  it('runs once while the address is on record and leaves the seat quantity unchanged', async () => {
    const E = person('erase'); await enrol(A, E); await makeDue(E.sub)
    const seen: { sub: string; email: string | null; displayName: string | null; rowPresent: boolean }[] = []
    registerBeforeErasureHook(async (tenant, member) => {
      expect(tenant.id).toBe(A.id)
      seen.push({ ...member, rowPresent: (await requestRow(member.sub)) !== undefined })
    })
    const r = await runAccountErasurePass(deps(), { tenantIds: [A.id], log: () => {} })
    expect(r.erased).toBeGreaterThanOrEqual(1)
    expect(seen.filter((s) => s.sub === E.sub)).toEqual([{ sub: E.sub, email: E.identifier, displayName: E.name, rowPresent: true }])
    expect(await requestRow(E.sub)).toBeUndefined()
    expect(await seatQuantity()).toBe(9)
  })

  it('when it throws, nothing is erased until a later pass succeeds', async () => {
    const F = person('fail'); await enrol(A, F); await makeDue(F.sub)
    registerBeforeErasureHook(async (_t, member) => { if (member.sub === F.sub) throw new Error('stripe unavailable') })
    const r = await runAccountErasurePass(deps(), { tenantIds: [A.id], log: () => {} })
    expect(r.failed).toBeGreaterThanOrEqual(1)
    expect((await requestRow(F.sub))!.deletion_requested_at).not.toBeNull()
    registerBeforeErasureHook(async () => {})
    await runAccountErasurePass(deps(), { tenantIds: [A.id], log: () => {} })
    expect(await requestRow(F.sub)).toBeUndefined()
  })
})

describe('the cancelled hook', () => {
  it('"Keep my account" calls it once, and not at all when there is nothing to cancel', async () => {
    const K = person('keep'); await enrol(A, K)
    const calls: { tenantId: string; sub: string }[] = []
    registerAccountDeletionCancelledHook(async (tenant, sub) => { calls.push({ tenantId: tenant.id, sub }) })
    const cookie = await signIn(A, K)
    expect((await call(A, 'POST', '/me/deletion', cookie, { password: PASSWORD })).statusCode).toBe(202)
    const again = await signIn(A, K)
    const kept = await call(A, 'DELETE', '/me/deletion', again)
    expect(kept.statusCode, kept.body).toBe(200)
    expect(calls).toEqual([{ tenantId: A.id, sub: K.sub }])
    expect((await call(A, 'DELETE', '/me/deletion', again)).statusCode).toBe(409)
    expect(calls).toHaveLength(1)
  })

  it('a failing hook does not undo this workspace\'s cancel', async () => {
    const H = person('hookfail'); await enrol(A, H)
    registerAccountDeletionCancelledHook(async () => { throw new Error('elsewhere down') })
    expect((await call(A, 'POST', '/me/deletion', await signIn(A, H), { password: PASSWORD })).statusCode).toBe(202)
    const kept = await call(A, 'DELETE', '/me/deletion', await signIn(A, H))
    expect(kept.statusCode).toBe(200)
    expect((await requestRow(H.sub))!.deletion_requested_at).toBeNull()
  })
})
