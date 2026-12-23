import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { normalizeShrinkRatio, normalizeBannedWords } from '../routes/abuse-config.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
let db: TenantDb
let app: FastifyInstance
// A private tenant: other suites running in parallel modify tenant_dev's abuse-filter row.
let pt: PrivateTenant

beforeAll(async () => {
  pt = await privateTenant(admin, 'tabusecfg')
  db = await acquireTenantDb(asTenant(pt.id))
  app = await buildApp(); await app.ready()
}, 30_000)
afterAll(async () => {
  await app.close(); await db.release(); await valkey.quit()
  await pt.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 30_000)

const dev = () => ({ authorization: pt.AUTH.authorization }) // dev-user is this tenant's admin
const get = (auth: Record<string, string>) => app.inject({ method: 'GET', url: '/admin/abuse-filter', headers: { host: pt.H.host, ...auth } })
const patch = (body: unknown, auth: Record<string, string>) => app.inject({ method: 'PATCH', url: '/admin/abuse-filter', headers: { host: pt.H.host, 'content-type': 'application/json', ...auth }, payload: JSON.stringify(body) })

describe('abuse-filter config normalization', () => {
  it('keeps a shrink ratio in (0,1] and turns anything else off', () => {
    expect(normalizeShrinkRatio(0.2)).toBe(0.2)
    expect(normalizeShrinkRatio(1)).toBe(1)
    expect(normalizeShrinkRatio(0)).toBeNull()
    expect(normalizeShrinkRatio(1.5)).toBeNull()
    expect(normalizeShrinkRatio(-0.3)).toBeNull()
    expect(normalizeShrinkRatio('0.2')).toBeNull() // a non-number never enables the guard
    expect(normalizeShrinkRatio(null)).toBeNull()
  })
  it('trims, drops empties, de-duplicates (case-insensitively) and caps banned words', () => {
    expect(normalizeBannedWords(['  a  ', 'A', '', '   ', 'b'])).toEqual(['a', 'b'])
    expect(normalizeBannedWords('nope')).toEqual([])
    expect(normalizeBannedWords([1, 'ok', null])).toEqual(['ok'])
    expect(normalizeBannedWords(Array.from({ length: 600 }, (_, i) => `w${i}`)).length).toBe(500)
  })
})

describe('GET/PATCH /admin/abuse-filter', () => {
  it('lets an admin save a normalized config and read it back', async () => {
    const r = await patch({ shrinkRatio: 1.5, bannedWords: ['  Spam ', 'spam', 'badword', ''] }, dev())
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ shrinkRatio: null, bannedWords: ['Spam', 'badword'] })
    expect((await get(dev())).json()).toEqual({ shrinkRatio: null, bannedWords: ['Spam', 'badword'] })
    // a valid ratio round-trips
    expect((await patch({ shrinkRatio: 0.25, bannedWords: [] }, dev())).json()).toEqual({ shrinkRatio: 0.25, bannedWords: [] })
  })

  it('returns 403 to a non-admin member on read and write', async () => {
    await ensureMembers(pt.id, ['abusecfg-nonadmin'])
    const sid = await createSession(valkey, { tenantId: pt.id, sub: 'abusecfg-nonadmin' })
    const cookie = { cookie: `${SESSION_COOKIE}=${sid}` }
    expect((await get(cookie)).statusCode).toBe(403)
    expect((await patch({ shrinkRatio: 0.5, bannedWords: ['x'] }, cookie)).statusCode).toBe(403)
    await deleteTuples(fgaClient, memberTuples(pt.id, ['abusecfg-nonadmin'])).catch(() => {})
  })
})

describe('saving on a tenant with no tenant_settings row', () => {
  // Provisioning creates no tenant_settings row, so a plain UPDATE would silently store nothing.
  let ft: PrivateTenant

  it('creates the row and returns the value on a later read', async () => {
    ft = await privateTenant(admin, 'tabusecfgnew')
    const [before] = await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM tenant_settings WHERE tenant_id = ${ft.id}`
    expect(before!.n, 'no row before the save').toBe('0')

    const fdb = await acquireTenantDb(asTenant(ft.id))
    try {
      const fapp = await buildApp()
      await fapp.ready()
      try {
        const fget = () => fapp.inject({ method: 'GET', url: '/admin/abuse-filter', headers: ft.AUTH })
        const fpatch = (body: unknown) =>
          fapp.inject({ method: 'PATCH', url: '/admin/abuse-filter', headers: { ...ft.H }, payload: JSON.stringify(body) })

        expect((await fpatch({ shrinkRatio: 0.4, bannedWords: ['spam'] })).json()).toEqual({ shrinkRatio: 0.4, bannedWords: ['spam'] })
        expect((await fget()).json(), 'value persisted').toEqual({ shrinkRatio: 0.4, bannedWords: ['spam'] })

        const [after] = await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM tenant_settings WHERE tenant_id = ${ft.id}`
        expect(after!.n, 'row created').toBe('1')
      } finally {
        await fapp.close()
      }
    } finally {
      await fdb.release()
    }
  })

  afterAll(async () => {
    if (!ft) return
    await admin`DELETE FROM tenant_settings WHERE tenant_id = ${ft.id}`.catch(() => {})
    await ft.dispose().catch(() => {})
  })
})
