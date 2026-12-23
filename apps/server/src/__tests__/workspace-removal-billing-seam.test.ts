// Billing hooks during removal, through the real routes, with stand-in hooks. A failing onRequested
// keeps the freeze and records the failure, restore reopens the workspace before calling billing and
// always succeeds, the restore response includes the paid-plan-ended notice, and a restore after the
// sweep claimed the row returns 410.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { registry } from '../db/index.js'
import { buildApp } from '../app.js'
import { hashPassword } from '../auth/password-hash.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { registerWorkspaceRemovalHooks, resetWorkspaceRemovalHooks, WORKSPACE_REMOVAL_GRACE_DAYS } from '../routes/workspace-removal.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const PASSWORD = 'correct horse battery staple orchid'
let app: FastifyInstance
let pt: PrivateTenant

const row = async () => (await admin<{ deleted_at: Date | null; removal_billing_failed_at: Date | null }[]>`
  SELECT deleted_at, removal_billing_failed_at FROM tenants WHERE id = ${pt.id}`)[0]!
const call = (method: 'POST' | 'DELETE', body?: unknown) => app.inject({
  method, url: '/tenant/removal',
  headers: { ...pt.AUTH, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  payload: body === undefined ? undefined : JSON.stringify(body),
})
const request = () => call('POST', { confirmSlug: 'trmbilling', password: PASSWORD })
const writeStatus = async () => (await app.inject({ method: 'PATCH', url: '/admin/abuse-filter', headers: pt.H, payload: JSON.stringify({ shrinkRatio: 0.5, bannedWords: [] }) })).statusCode

beforeAll(async () => {
  pt = await privateTenant(admin, 'trmbilling')
  await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
              VALUES (${pt.id}, 'dev-user', 'dev-user@trmbilling.test', ${await hashPassword(PASSWORD)})
              ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`
  app = await buildApp(); await app.ready()
}, 30_000)
afterEach(async () => {
  resetWorkspaceRemovalHooks()
  await admin`UPDATE tenants SET deleted_at = NULL, deletion_requested_by = NULL, removal_sweep_started_at = NULL,
                removal_billing_failed_at = NULL, removal_billing_failure_recorded_at = NULL, removal_plan_ended_at = NULL WHERE id = ${pt.id}`
  registry.forget(pt)
})
afterAll(async () => {
  await app.close(); await valkey.quit()
  await admin`DELETE FROM local_credentials WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 30_000)

describe('the request', () => {
  it('a failing billing hook keeps the freeze and records the failure on the row', async () => {
    registerWorkspaceRemovalHooks({ onRequested: async () => { throw new Error('stripe is down') } })
    const r = await request()
    expect(r.statusCode, r.body).toBe(202)
    const after = await row()
    expect(after.deleted_at, 'should stay frozen').not.toBeNull()
    expect(after.removal_billing_failed_at, 'failure should be recorded').not.toBeNull()
    expect(await writeStatus()).toBe(423)
  })

  it('a succeeding hook records no failure', async () => {
    const calls: string[] = []
    registerWorkspaceRemovalHooks({ onRequested: async (id, removal) => { calls.push(id); expect(removal.requestedAt).toBeInstanceOf(Date) } })
    expect((await request()).statusCode).toBe(202)
    expect(calls).toEqual([pt.id])
    expect((await row()).removal_billing_failed_at).toBeNull()
  })
})

describe('the restore', () => {
  it('reopens the workspace before billing is asked, and passes the removal it is undoing', async () => {
    registerWorkspaceRemovalHooks({ onRequested: async () => { throw new Error('stripe is down') } })
    expect((await request()).statusCode).toBe(202)
    const requestedAt = (await row()).deleted_at!
    const seen: { state: string; requestedAt: number }[] = []
    registerWorkspaceRemovalHooks({ onRestored: async (_id, removal) => { seen.push({ state: (await row()).deleted_at ? 'frozen' : 'open', requestedAt: removal.requestedAt.getTime() }) } })
    const r = await call('DELETE')
    expect(r.statusCode, r.body).toBe(200)
    expect(seen).toEqual([{ state: 'open', requestedAt: requestedAt.getTime() }])
    const after = await row()
    expect(after.deleted_at).toBeNull()
    expect(after.removal_billing_failed_at, 'failure should be cleared').toBeNull()
    expect(r.json().paidPlanEnded, 'nothing ended').toBeNull()
    expect(await writeStatus()).toBe(200)
  })

  it('restores even when the billing hook throws, and returns the notice', async () => {
    expect((await request()).statusCode).toBe(202)
    registerWorkspaceRemovalHooks({
      onRestored: async (id) => {
        await admin`UPDATE tenants SET removal_plan_ended_at = now() WHERE id = ${id}`
        throw Object.assign(new Error('Your card was declined.'), { statusCode: 402 })
      },
    })
    const r = await call('DELETE')
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().code, 'no billing error code is answered any more').toBeUndefined()
    expect(r.json().paidPlanEnded?.at, 'the administrator is told the paid plan ended').toEqual(expect.any(String))
    expect((await row()).deleted_at).toBeNull()
    expect(await writeStatus(), 'not frozen').toBe(200)
    // The settings screen reads the same notice, and an admin can dismiss it.
    const state = await app.inject({ method: 'GET', url: '/tenant/removal', headers: pt.AUTH })
    expect(state.json().paidPlanEnded?.at).toEqual(expect.any(String))
    const dismissed = await app.inject({ method: 'DELETE', url: '/tenant/removal/plan-notice', headers: pt.AUTH })
    expect(dismissed.statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/tenant/removal', headers: pt.AUTH })).json().paidPlanEnded).toBeNull()
  })

  it('returns 410 when the sweep has claimed the row', async () => {
    // Within the window, but already claimed by the sweep, set directly so the test does not depend on timing.
    await admin`UPDATE tenants SET deleted_at = now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS - 1}),
                  deletion_requested_by = 'dev-user', removal_sweep_started_at = now() WHERE id = ${pt.id}`
    registry.forget(pt)
    const calls: string[] = []
    registerWorkspaceRemovalHooks({ onRestored: async () => { calls.push('restored') }, onRequested: async () => { calls.push('cancelled again') } })
    const r = await call('DELETE')
    expect(r.statusCode).toBe(410)
    expect(calls).toEqual([])
    expect((await row()).deleted_at, 'the claim stands').not.toBeNull()
  })

  it('returns 410 after the grace period without calling billing', async () => {
    await admin`UPDATE tenants SET deleted_at = now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS + 1}), deletion_requested_by = 'dev-user' WHERE id = ${pt.id}`
    registry.forget(pt)
    const calls: string[] = []
    registerWorkspaceRemovalHooks({ onRestored: async () => { calls.push('restored') } })
    expect((await call('DELETE')).statusCode).toBe(410)
    expect(calls).toEqual([])
  })
})
