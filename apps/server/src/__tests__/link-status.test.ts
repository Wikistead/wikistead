import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples, writeTuples, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { mintGuestToken } from '@wikistead/auth'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, MAX_LINK_STATUS_IDS } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant

let db: TenantDb
let app: FastifyInstance
let mySpace: string
let otherSpace: string
let viewable!: string // created by dev-user
let hidden!: string   // in a space dev-user is not in
const NONEXISTENT = '00000000-0000-4000-8000-000000000000' // well-formed but unused
const cleanup: string[] = []

const linkStatus = (ids: unknown, token = 'dev-token') =>
  app.inject({
    method: 'POST',
    url: '/pages/link-status',
    headers: { host: HOST, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    payload: { ids },
  })

beforeAll(async () => {
  await driver.ensureIndex()
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
  // Space creation is granted to tenant members, so fixture users must be members.
  await ensureMembers(TENANT, ['dev-user', 'ls-other-user'])
  const sfx = Date.now().toString(36)
  mySpace = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `ls-mine-${sfx}` })).id
  otherSpace = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'ls-other-user', plan: 'free', name: `ls-other-${sfx}` })).id
  viewable = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId: mySpace, userId: 'dev-user', title: 'mine' })).id
  hidden = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId: otherSpace, userId: 'ls-other-user', title: 'theirs' })).id
  cleanup.push(viewable, hidden)
}, 60_000)

afterAll(async () => {
  for (const id of cleanup) {
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: mySpace, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: otherSpace, userId: 'ls-other-user' }).catch(() => {})
  await db.release(); await admin.end(); await pool.end()
}, 60_000)

describe('POST /pages/link-status', () => {
  it('returns only the viewable ids', async () => {
    const res = await linkStatus([viewable])
    expect(res.statusCode).toBe(200)
    expect(res.json().viewable).toEqual([viewable])
  })

  it('a non-existent id and an unviewable page are indistinguishable', async () => {
    const res = await linkStatus([viewable, hidden, NONEXISTENT])
    const view: string[] = res.json().viewable
    expect(view).toContain(viewable)
    expect(view).not.toContain(hidden)
    expect(view).not.toContain(NONEXISTENT)
    expect(view).toEqual([viewable])
  })

  // Counts what reaches FGA. Timing would be unreliable because a `view` on a page with no tuples is slow (FGA
  // exhausts the union graph), so a time limit would depend on machine load.
  it('de-duplicates and caps the batch', async () => {
    const dup = await linkStatus([viewable, viewable, viewable])
    expect(dup.json().viewable).toEqual([viewable])

    const real = app.fga.batchCheck.bind(app.fga)
    const waves: number[] = []
    const spy = vi.spyOn(app.fga, 'batchCheck').mockImplementation((async (body: { checks: unknown[] }, ...rest: unknown[]) => {
      waves.push(body.checks.length)
      return real(body as never, ...(rest as []))
    }) as never)
    try {
      // Over the cap is refused. A truncated id would look denied and the editor
      // would strike through live links.
      const many = [viewable, ...Array.from({ length: 400 }, (_v, i) => `zz-${i}`)]
      const capped = await linkStatus(many)
      expect(capped.statusCode, 'over-cap request is refused').toBe(400)
      expect(capped.json().code, 'refusal code').toBe('too_many_ids')
      expect(waves.length, 'refused request never reaches the store').toBe(0)

      // The cap is inclusive.
      const atCap = await linkStatus([viewable, ...Array.from({ length: 255 }, (_v, i) => `zz-${i}`)])
      expect(atCap.statusCode, 'request at the cap is answered').toBe(200)
      expect(atCap.json().viewable).toEqual([viewable])
    } finally {
      spy.mockRestore()
    }
    const asked = waves.reduce((a, b) => a + b, 0)
    // Assert the literal 256 so that raising the constant fails here.
    expect(MAX_LINK_STATUS_IDS, 'the cap is 256').toBe(256)
    // The cheap pass adds view_base/restricted/trashed checks, and these ids never settle: 4 passes.
    expect(asked, `ids sent to the store (waves: ${waves.join(', ')})`).toBe(4 * 256)
    // Count round-trips too.
    expect(Math.max(...waves), 'no wave exceeds the store batch limit').toBeLessThanOrEqual(50)
    expect(waves.length, `round-trips for 256 ids (waves: ${waves.join(', ')})`).toBeLessThanOrEqual(4 * Math.ceil(256 / 50))
  }, 30_000)

  it('ignores malformed ids (non-strings / empty) without erroring', async () => {
    const res = await linkStatus([viewable, '', 123, null, { x: 1 }])
    expect(res.statusCode).toBe(200)
    expect(res.json().viewable).toEqual([viewable])
  })

  it('rejects an unauthenticated caller (401)', async () => {
    const res = await app.inject({ method: 'POST', url: '/pages/link-status', headers: { host: HOST, 'content-type': 'application/json' }, payload: { ids: [viewable] } })
    expect(res.statusCode).toBe(401)
  })

  // A guest's result comes from its own FGA checks on `share_link:<id>`.
  it('a share-link guest sees only the page its link grants', async () => {
    const LINK = `ls-link-${Date.now().toString(36)}`
    // Relation as written by share-links.ts relationForResource.
    await writeTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'view_direct', object: `page:${viewable}` }])
    try {
      const tok = await mintGuestToken(
        { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 },
        { tenantId: TENANT, shareLinkId: LINK, resource: { type: 'page', id: viewable }, capability: 'view' },
      )
      const res = await linkStatus([viewable, hidden, NONEXISTENT], tok)
      expect(res.statusCode).toBe(200)
      expect(res.json().viewable).toEqual([viewable])
    } finally {
      await deleteTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'view_direct', object: `page:${viewable}` }]).catch(() => {})
    }
  })
})
