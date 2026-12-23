// `trashPage` writes the FGA marker before `deleted_at`. In between only the `view` check hides the page,
// so this writes the marker directly to create that state.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, listBranch } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SUBJ = 'user:dev-user'

let tenant: Tenant, db: TenantDb, spaceId: string, parentId: string, visibleId: string, windowId: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `trashwindow-${STAMP}`,
  })
  spaceId = space.id
  const parent = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `trashwindow-parent-${STAMP}`, parentId: null,
  })
  parentId = parent.id
  const visible = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `trashwindow-visible-${STAMP}`, parentId,
  })
  visibleId = visible.id
  const windowPage = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `trashwindow-window-${STAMP}`, parentId,
  })
  windowId = windowPage.id
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: 'user:*', relation: 'trashed', object: `page:${windowId}` },
    { user: 'share_link:*', relation: 'trashed', object: `page:${windowId}` },
  ]).catch(() => {})
  for (const id of [visibleId, windowId, parentId]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
  await admin.end()
}, 300_000)

describe('page with the trashed marker but no deleted_at', () => {
  it('is not listed by listBranch', async () => {
    // The marker is set in FGA and nothing has changed in SQL.
    await writeTuples(fgaClient, [
      { user: 'user:*', relation: 'trashed', object: `page:${windowId}` },
      { user: 'share_link:*', relation: 'trashed', object: `page:${windowId}` },
    ])
    const [row] = await admin`SELECT deleted_at FROM pages WHERE id = ${windowId}`
    expect(row.deleted_at, 'deleted_at should be unset').toBeNull()

    const out = await listBranch(db, fgaClient, { spaceId, parentId, subject: SUBJ, limit: 50 })
    expect(out.pages.map((p) => p.id), 'the marked-trashed page must not appear').not.toContain(windowId)
    // Also check something is returned, so an empty result does not pass.
    expect(out.pages.map((p) => p.id)).toContain(visibleId)
  })
})
