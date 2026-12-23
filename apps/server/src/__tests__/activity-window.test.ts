// `/me/activity` returns at most one row per calendar day within a twelve-month window. The query
// scan cannot see this bound (it lives in derived tables), so it is checked here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { getMyActivity } from '../routes/account.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SUB = `actwin-${STAMP}`
// Days inside the window, each carrying several events, plus days well outside it.
const INSIDE_DAYS = 12
const EVENTS_PER_DAY = 7
const OUTSIDE_DAYS = 5

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `actwin-space-${STAMP}`,
  })
  spaceId = space.id
  const page = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'actwin-page', parentId: null,
  })
  pageId = page.id

  // Several revisions on each of the last few days, starting a day back to avoid the timezone edge.
  for (let d = 1; d <= INSIDE_DAYS; d++) {
    for (let e = 0; e < EVENTS_PER_DAY; e++) {
      await admin`
        INSERT INTO revisions (tenant_id, page_id, title, ydoc, created_by, created_at)
        VALUES (${tenant.id}, ${pageId}, ${`in-${d}-${e}`}, '\\x00'::bytea, ${`user:${SUB}`},
                now() - (${d} || ' days')::interval - (${e} || ' hours')::interval)`
    }
  }
  // Outside: one revision on each of several days more than a year ago.
  for (let d = 0; d < OUTSIDE_DAYS; d++) {
    await admin`
      INSERT INTO revisions (tenant_id, page_id, title, ydoc, created_by, created_at)
      VALUES (${tenant.id}, ${pageId}, ${`out-${d}`}, '\\x00'::bytea, ${`user:${SUB}`},
              now() - interval '13 months' - (${d} || ' days')::interval)`
  }
}, 300_000)

afterAll(async () => {
  await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await admin.end()
}, 300_000)

describe('activity heatmap bounds', () => {
  it('returns one row per day regardless of event count', async () => {
    const { days } = await getMyActivity(db, { subject: SUB, tz: 'UTC' })
    const mine = days.filter((d) => d.count > 0 && d.edits > 0)
    const busiest = mine.find((d) => d.edits === EVENTS_PER_DAY)
    expect(busiest, `no day carried all ${EVENTS_PER_DAY} events`)
      .toBeDefined()
    const dayKeys = mine.map((d) => d.day)
    expect(dayKeys.length, 'a day is repeated').toBe(new Set(dayKeys).size)
  }, 300_000)

  it('omits events older than the window', async () => {
    const { days } = await getMyActivity(db, { subject: SUB, tz: 'UTC' })
    const cutoff = new Date(Date.now() - 366 * 24 * 3600 * 1000).toISOString().slice(0, 10)
    const stale = days.filter((d) => d.day < cutoff)
    expect(stale.map((d) => d.day), 'days older than the window came back').toEqual([])
  }, 300_000)

  it('never returns more than a year of days', async () => {
    const { days } = await getMyActivity(db, { subject: SUB, tz: 'UTC' })
    // 366 for a leap year, +1 for the timezone shift at either edge.
    expect(days.length, 'bounded by the window').toBeLessThanOrEqual(367)
  }, 300_000)

  it('counts events inside the window', async () => {
    const { days } = await getMyActivity(db, { subject: SUB, tz: 'UTC' })
    const total = days.reduce((n, d) => n + d.edits, 0)
    expect(total, 'recent events are counted')
      .toBeGreaterThanOrEqual(INSIDE_DAYS * EVENTS_PER_DAY)
  }, 300_000)
})
