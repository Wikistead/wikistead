// Moderators can edit (frozen pages included), freeze and patrol, but not manage. Private pages need a
// direct moderate grant, and share links can never be moderators.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace, grantSpaceAccess, listAllSpaceAccess } from '../routes/spaces.js'
import { createPage, deletePage, getPage, grantPageAccess, listAllPageAccess, setPageFrozen, unsetPageFrozen } from '../routes/pages.js'
import { markPatrolled, unmarkPatrolled } from '../routes/notifications.js'
import type { Tenant } from '@wikistead/types'

const SA = 'modrole-space'
const PG = 'modrole-page'      // published, non-private
const PRIV = 'modrole-private' // published, private (pair-marked)
const MOD = 'user:modrole-moderator'   // space moderator only, without editor or manager
const MGR = 'user:modrole-manager'     // space manager
const ED = 'user:modrole-editor'       // plain space editor
const page = (id: string) => ({ type: 'page' as const, id })

const base = [
  { user: `space:${SA}`, relation: 'space', object: `page:${PG}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${PRIV}` },
  { user: MOD, relation: 'moderator', object: `space:${SA}` },
  { user: MGR, relation: 'manager', object: `space:${SA}` },
  { user: ED, relation: 'editor_member', object: `space:${SA}` },
  // PRIV carries both private tuples
  { user: 'user:*', relation: 'private', object: `page:${PRIV}` },
  { user: 'share_link:*', relation: 'private', object: `page:${PRIV}` },
]
const FROZEN_PAIR = (id: string) => [
  { user: 'user:*', relation: 'frozen', object: `page:${id}` },
  { user: 'share_link:*', relation: 'frozen', object: `page:${id}` },
]

beforeAll(async () => {
  await writeTuples(fgaClient, base)
})

afterAll(async () => {
  await deleteTuples(fgaClient, base).catch(() => {})
  await deleteTuples(fgaClient, [...FROZEN_PAIR(PG), { user: MOD, relation: 'moderate', object: `page:${PRIV}` }]).catch(() => {})
})

const can = (user: string, relation: string, id: string) =>
  fgaClient.check({ user, relation, object: `page:${id}` }).then((r) => r.allowed ?? false)

describe('moderator DSL matrix (real OpenFGA, synthetic tuples)', () => {
  it('lets a space moderator moderate and edit a normal page but never manage it', async () => {
    expect(await can(MOD, 'moderate', PG)).toBe(true)
    expect(await can(MOD, 'edit', PG)).toBe(true)  // via the bypass line
    expect(await can(MOD, 'view', PG)).toBe(true)  // edit ⊆ comment ⊆ viewable
    expect(await can(MOD, 'manage', PG)).toBe(false) // no grants, delete or settings
  })

  it('lets a manager moderate and refuses a plain editor', async () => {
    expect(await can(MGR, 'moderate', PG)).toBe(true)
    expect(await can(ED, 'moderate', PG)).toBe(false)
  })

  it('lets moderate bypass a freeze while an editor cannot edit the frozen page', async () => {
    await writeTuples(fgaClient, FROZEN_PAIR(PG))
    try {
      expect(await can(MOD, 'edit', PG)).toBe(true)
      expect(await can(MGR, 'edit', PG)).toBe(true)
      expect(await can(ED, 'edit', PG)).toBe(false)
    } finally {
      await deleteTuples(fgaClient, FROZEN_PAIR(PG))
    }
  })

  it('a space moderator off the allowlist has no access to a private page', async () => {
    expect(await can(MOD, 'moderate', PRIV)).toBe(false) // moderate_from_space is private-guarded
    expect(await can(MOD, 'edit', PRIV)).toBe(false)
    expect(await can(MOD, 'view', PRIV)).toBe(false)     // no view either
    expect(await can(MGR, 'moderate', PRIV)).toBe(false) // same for a space manager (private parity)
  })

  it('a direct moderate grant on a private page allows moderate and edit', async () => {
    await writeTuples(fgaClient, [{ user: MOD, relation: 'moderate', object: `page:${PRIV}` }])
    try {
      expect(await can(MOD, 'moderate', PRIV)).toBe(true)
      expect(await can(MOD, 'edit', PRIV)).toBe(true)   // moderate implies edit
      expect(await can(MOD, 'manage', PRIV)).toBe(false) // never manage
    } finally {
      await deleteTuples(fgaClient, [{ user: MOD, relation: 'moderate', object: `page:${PRIV}` }])
    }
    expect(await can(MOD, 'moderate', PRIV)).toBe(false) // revoke restores the deny
  })

  it('a share link cannot be a moderator', async () => {
    await expect(
      writeTuples(fgaClient, [{ user: 'share_link:modrole-link', relation: 'moderator', object: `space:${SA}` }]),
    ).rejects.toThrow()
    await expect(
      writeTuples(fgaClient, [{ user: 'share_link:modrole-link', relation: 'moderate', object: `page:${PG}` }]),
    ).rejects.toThrow()
  })
})

// ── Product write paths ──
describe('moderator product write paths (real PG + OpenFGA)', () => {
  const driver = new LogicalSearchDriver()
  let tenant: Tenant
  let db: TenantDb
  let spaceId: string
  let pageId: string
  const MODSUB = 'modrole-wp-moderator'

  beforeAll(async () => {
    const registry = new TenantRegistry(pool)
    tenant = (await registry.findBySlug('dev'))!
    db = await acquireTenantDb(tenant)
    const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'modrole-wp-space' })
    spaceId = space.id
    const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'Moderate me' })
    pageId = p.id
    // A draft has no page#space tuple, which moderate_from_space needs, so simulate publishing.
    await writeTuples(fgaClient, [{ user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` }])
  }, 60_000)

  afterAll(async () => {
    await deleteTuples(fgaClient, [{ user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` }]).catch(() => {})
    await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
    await db.release()
    await pool.end()
  }, 60_000)

  it('granting `moderate` on a space writes space#moderator and is listed', async () => {
    await grantSpaceAccess(db, fgaClient, driver, { spaceId, tenantId: tenant.id, userId: 'dev-user', grantee: `user:${MODSUB}`, capability: 'moderate', plan: tenant.plan })
    const grants = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: tenant.id, userId: 'dev-user' })
    expect(grants.some((g) => g.grantee === `user:${MODSUB}` && g.capability === 'moderate')).toBe(true)
    // and it resolves: the appointee moderates the space's page
    expect(await can(`user:${MODSUB}`, 'moderate', pageId)).toBe(true)
  })

  it('a moderator can freeze and unfreeze', async () => {
    await setPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: MODSUB, level: 'full' })
    expect((await getPage(db, fgaClient, { pageId, userId: 'dev-user' })).frozen).toBe('full')
    await unsetPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: MODSUB })
    expect((await getPage(db, fgaClient, { pageId, userId: 'dev-user' })).frozen).toBe(null)
  })

  it('getPage exposes canModerate=true for the moderator, canManage=false', async () => {
    const meta = await getPage(db, fgaClient, { pageId, userId: MODSUB })
    expect(meta.canModerate).toBe(true)
    expect(meta.canManage).toBe(false)
  })

  it('a moderator cannot grant page access (403)', async () => {
    await expect(
      grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: MODSUB, grantee: 'user:modrole-someone', relation: 'view' }),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('`moderate` can be granted on a page and is listed', async () => {
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'user:modrole-pagemod', relation: 'moderate', plan: tenant.plan })
    const grants = await listAllPageAccess(fgaClient, db, { pageId, tenantId: tenant.id, userId: 'dev-user' })
    expect(grants.some((g) => g.grantee === 'user:modrole-pagemod' && g.relation === 'moderate')).toBe(true)
    expect(await can('user:modrole-pagemod', 'moderate', pageId)).toBe(true)
    expect(await can('user:modrole-pagemod', 'manage', pageId)).toBe(false)
  })

  it('lets a moderator patrol and answers 403 to a plain member', async () => {
    // a synthetic feed event to patrol, inserted as fanOutFeedEvent would
    const [ev] = await db.sql<[{ id: string }]>`
      INSERT INTO feed_events (tenant_id, event_type, page_id, actor)
      VALUES (${tenant.id}, 'page.published', ${pageId}, 'user:dev-user') RETURNING id`
    // Both the moderator and a plain viewer can view the page, so only the capability check differs.
    await writeTuples(fgaClient, [{ user: 'user:modrole-member', relation: 'viewer', object: `space:${spaceId}` }])
    try {
      await markPatrolled(db, fgaClient, { tenantId: tenant.id, subject: `user:${MODSUB}`, memberSub: MODSUB, feedEventId: ev.id })
      await unmarkPatrolled(db, fgaClient, { tenantId: tenant.id, subject: `user:${MODSUB}`, feedEventId: ev.id })
      await expect(
        markPatrolled(db, fgaClient, { tenantId: tenant.id, subject: 'user:modrole-member', memberSub: 'modrole-member', feedEventId: ev.id }),
      ).rejects.toMatchObject({ statusCode: 403 })
    } finally {
      await db.sql`DELETE FROM feed_events WHERE id = ${ev.id}`
      await deleteTuples(fgaClient, [{ user: 'user:modrole-member', relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})
    }
  })
})
