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
import { listFeed } from '../routes/notifications.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const OTHER = 'tenant_acme'
const MEMBER = 'feed-actor-member'
const FOREIGN = 'feed-actor-foreign'

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'feed-actor-space' })
  spaceId = space.id
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'feed-actor' })
  pageId = p.id
  await admin`INSERT INTO members (tenant_id, sub, email, role, display_name, display_name_override) VALUES
    (${TENANT}, ${MEMBER}, ${MEMBER + '@e2e.test'}, 'member', 'IdP F', 'Member Actor'),
    (${OTHER}, ${FOREIGN}, ${FOREIGN + '@e2e.test'}, 'member', 'Foreign IdP', 'Foreign Actor')
    ON CONFLICT DO NOTHING`
  // Actors are stored as FGA principals (`user:<sub>`, guest:, anon:). The page is viewable by dev-user.

  await admin`INSERT INTO feed_events (tenant_id, event_type, page_id, space_id, actor) VALUES
    (${TENANT}, 'page.published', ${pageId}, ${spaceId}, ${'user:' + MEMBER}),
    (${TENANT}, 'page.published', ${pageId}, ${spaceId}, ${'user:' + FOREIGN}),
    (${TENANT}, 'page.published', ${pageId}, ${spaceId}, 'guest:abc-123')`
}, 40_000)

afterAll(async () => {
  await admin`DELETE FROM feed_events WHERE page_id = ${pageId}`.catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM members WHERE sub LIKE 'feed-actor-%'`.catch(() => {})
  await db.release()
  await pool.end().catch(() => {})
  await admin.end().catch(() => {})
}, 40_000)

describe('listFeed actor identity', () => {
  it('resolves member actor names and returns null for cross-tenant and guest actors', async () => {
    const feed = await listFeed(db, fgaClient, { subject: 'user:dev-user', spaceId })
    const byActor = (a: string) => feed.find((f) => f.actor === a)!
    expect(byActor('user:' + MEMBER).actorName).toBe('Member Actor')
    expect(byActor('user:' + FOREIGN).actorName).toBeNull() // cross-tenant → RLS absent
    expect(byActor('guest:abc-123').actorName).toBeNull()   // guest actor dropped
    const json = JSON.stringify(feed)
    expect(json).not.toContain('@e2e.test')
    expect(json).not.toContain('Foreign')
  })
})
