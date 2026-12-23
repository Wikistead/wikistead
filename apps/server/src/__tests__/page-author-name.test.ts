// getPage resolves the author's name (override, else the OIDC name) for any viewer. It never returns an
// email, and returns null for another tenant's member or a guest.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, getPage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const OTHER = 'tenant_acme'

const NAMED = 'authorname-named' // override and avatar set
const PLAIN = 'authorname-plain' // only the IdP name
const EMPTY = 'authorname-empty' // no name at all
const FOREIGN = 'authorname-foreign' // member of another tenant

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'authorname-space' })
  spaceId = space.id
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'authorname' })
  pageId = p.id
  await admin`INSERT INTO members (tenant_id, sub, email, role, display_name, display_name_override, avatar_image_key) VALUES
    (${tenant.id}, ${NAMED}, ${NAMED + '@e2e.test'}, 'member', 'IdP Name', 'Chosen Name', 'avatars/author.png'),
    (${tenant.id}, ${PLAIN}, ${PLAIN + '@e2e.test'}, 'member', 'Plain Name', NULL, NULL),
    (${tenant.id}, ${EMPTY}, ${EMPTY + '@e2e.test'}, 'member', NULL, NULL, NULL),
    (${OTHER}, ${FOREIGN}, ${FOREIGN + '@e2e.test'}, 'member', 'Foreign IdP', 'Foreign Chosen', NULL)
    ON CONFLICT DO NOTHING`
}, 30_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM members WHERE sub LIKE 'authorname-%'`.catch(() => {})
  await db.release() // release before pool.end(), which would otherwise wait
  await pool.end().catch(() => {})
  await admin.end().catch(() => {})
}, 60_000)

async function metaWith(createdBy: string | null, updatedBy: string | null) {
  await admin`UPDATE pages SET created_by = ${createdBy}, updated_by = ${updatedBy} WHERE id = ${pageId}`
  return getPage(db, fgaClient, { pageId, userId: 'dev-user' })
}

describe('getPage author identity', () => {
  it('resolves the override or OIDC name, including uncustomized members', async () => {
    const p = await metaWith(NAMED, PLAIN)
    expect(p.createdByName).toBe('Chosen Name') // override wins
    expect(p.createdByHasAvatar).toBe(true)
    // A member who never customized still shows their IdP name.
    expect(p.updatedByName).toBe('Plain Name')
    expect(p.updatedByHasAvatar).toBe(false)
  })

  it('never falls back to an email or local-part, so a member with no name is null', async () => {
    const p = await metaWith(EMPTY, EMPTY)
    expect(p.createdByName).toBeNull()
    expect(p.createdByHasAvatar).toBe(false)
    expect(JSON.stringify(p)).not.toContain('@e2e.test') // the email never appears
  })

  it('a cross-tenant author resolves to null', async () => {
    const p = await metaWith(FOREIGN, FOREIGN)
    expect(p.createdByName).toBeNull()
    expect(p.createdByHasAvatar).toBe(false)
    expect(JSON.stringify(p)).not.toContain('Foreign') // neither name crosses the tenant
  })

  it('a guest author gets no name', async () => {
    const p = await metaWith('guest:abc-123', 'anon:7f3a1b2c3d4e')
    expect(p.createdByName).toBeNull()
    expect(p.updatedByName).toBeNull()
  })
})
