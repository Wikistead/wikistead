import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE, tenantDefaultLang } from '../auth/session.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
let db: TenantDb
let app: FastifyInstance
// A private tenant, since parallel test files also use tenant_dev's settings row.
let pt: PrivateTenant

beforeAll(async () => {
  pt = await privateTenant(admin, 'tdefaultlang')
  await admin`INSERT INTO tenant_settings (tenant_id) VALUES (${pt.id}) ON CONFLICT (tenant_id) DO NOTHING`
  db = await acquireTenantDb(asTenant(pt.id))
  app = await buildApp(); await app.ready()
}, 30_000)
afterAll(async () => {
  await app.close(); await db.release(); await valkey.quit()
  await pt.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 30_000)

const dev = () => ({ authorization: pt.AUTH.authorization }) // dev-user is this tenant's admin
const get = (auth: Record<string, string>) => app.inject({ method: 'GET', url: '/admin/default-lang', headers: { host: pt.H.host, ...auth } })
const put = (body: unknown, auth: Record<string, string>) => app.inject({ method: 'PUT', url: '/admin/default-lang', headers: { host: pt.H.host, 'content-type': 'application/json', ...auth }, payload: JSON.stringify(body) })

describe('GET/PUT /admin/default-lang', () => {
  it('reads null before any admin has chosen', async () => {
    expect((await get(dev())).json()).toEqual({ defaultLang: null })
  })

  it('rejects an unknown language and leaves the stored value unchanged', async () => {
    const r = await put({ defaultLang: 'xx' }, dev())
    expect(r.statusCode).toBe(400)
    expect((await get(dev())).json()).toEqual({ defaultLang: null })
  })

  it('an admin persists a known language, and tenantDefaultLang() itself sees it', async () => {
    expect((await put({ defaultLang: 'ja' }, dev())).json()).toEqual({ defaultLang: 'ja' })
    expect((await get(dev())).json()).toEqual({ defaultLang: 'ja' })
    expect(await tenantDefaultLang(db)).toBe('ja')
  })

  it('can be cleared to null, so tenantDefaultLang() falls back to en', async () => {
    expect((await put({ defaultLang: null }, dev())).json()).toEqual({ defaultLang: null })
    expect((await get(dev())).json()).toEqual({ defaultLang: null })
    expect(await tenantDefaultLang(db)).toBe('en')
  })

  it('returns 403 to a non-admin member for read and write', async () => {
    await ensureMembers(pt.id, ['defaultlang-nonadmin'])
    const sid = await createSession(valkey, { tenantId: pt.id, sub: 'defaultlang-nonadmin' })
    const cookie = { cookie: `${SESSION_COOKIE}=${sid}` }
    expect((await get(cookie)).statusCode).toBe(403)
    expect((await put({ defaultLang: 'ja' }, cookie)).statusCode).toBe(403)
    await deleteTuples(fgaClient, memberTuples(pt.id, ['defaultlang-nonadmin'])).catch(() => {})
  })
})
