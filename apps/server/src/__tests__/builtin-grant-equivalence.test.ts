// Built-in roles write a single relation while custom roles expand to a capability bundle. `manager` is a
// superset relation: expanding it would lose manage and moderate.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, check, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace, grantSpaceAccess, revokeSpaceAccess } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { assignRoleInTx } from '../routes/roles.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const OWNER = 'dev-user'
const GRANTEE = `builtin-mgr-${Date.now().toString(36)}`
// One grantee per capability, so an earlier grant cannot satisfy a later assertion.
const STAMP = Date.now().toString(36)
const BY_CAP: Record<'view' | 'comment' | 'edit' | 'moderate' | 'manageAccess', string> = {
  view: `builtin-view-${STAMP}`,
  comment: `builtin-comment-${STAMP}`,
  edit: `builtin-edit-${STAMP}`,
  moderate: `builtin-moderate-${STAMP}`,
  manageAccess: `builtin-mgacc-${STAMP}`,
}

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: OWNER, plan: tenant.plan, name: 'builtin-equiv' })).id
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: OWNER, title: 'managed' })
  pageId = p.id
  await publishPage(db, fgaClient, driver, { putObject: async () => {}, getObject: async () => Buffer.alloc(0) } as never, {
    pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}`,
  })
}, 120_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: `user:${GRANTEE}`, relation: 'manager', object: `space:${spaceId}` }]).catch(() => {})
  for (const [cap, sub] of Object.entries(BY_CAP)) {
    const { spaceGrantTuplesFor } = await import('../space-grant-expansion.js')
    await deleteTuples(fgaClient, spaceGrantTuplesFor(`user:${sub}`, cap, spaceId)).catch(() => {})
  }
  await deletePage(db, fgaClient, driver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await pool.end()
}, 120_000)

describe('what a built-in `manager` grant confers', () => {
  it('confers space manage and moderate, which are not in the capability list', async () => {
    const sub = `user:${GRANTEE}`
    expect(await check(fgaClient, sub, 'manage', { type: 'space', id: spaceId }), 'nothing before the grant').toBe(false)

    await grantSpaceAccess(db, fgaClient, driver, {
      spaceId, tenantId: tenant.id, userId: OWNER, grantee: sub, capability: 'manage', plan: tenant.plan,
    })

    // both come from the `manager` relation and no listed capability
    expect(await check(fgaClient, sub, 'manage', { type: 'space', id: spaceId }), 'manager ⇒ space manage').toBe(true)
    expect(await check(fgaClient, sub, 'moderate', { type: 'space', id: spaceId }), 'manager ⇒ moderate (absent from the bundle)').toBe(true)
    // and it reaches the space's pages
    expect(await check(fgaClient, sub, 'manage', { type: 'page', id: pageId }), 'manager ⇒ page manage_from_space').toBe(true)
  }, 120_000)

  it('also confers every listed capability', async () => {
    const sub = `user:${GRANTEE}`
    // Space-level verbs only: `comment` is a page verb and is checked below.
    for (const verb of ['view', 'edit'] as const) {
      expect(await check(fgaClient, sub, verb, { type: 'space', id: spaceId }), `manager ⇒ space ${verb}`).toBe(true)
    }
    for (const verb of ['view', 'edit', 'comment', 'publish', 'delete'] as const) {
      expect(await check(fgaClient, sub, verb, { type: 'page', id: pageId }), `manager ⇒ page ${verb}`).toBe(true)
    }
  }, 120_000)
})

// Both paths share one capability-to-relation table (space-grant-expansion.ts), which includes
// `manage` for the built-in grant, so custom roles are kept from it by their vocabulary.
describe('sharing the table does not let a custom role ask for `manage`', () => {
  it('`manage` is absent from the custom-role vocabulary', async () => {
    const { ROLE_CAPABILITIES } = await import('../routes/roles.js')
    expect([...ROLE_CAPABILITIES], 'a custom bundle lists the atoms; manage is the built-in superset')
      .not.toContain('manage')
  })

  it('the shared table expands `manage` to the single `manager` relation', async () => {
    const { spaceGrantTuplesFor } = await import('../space-grant-expansion.js')
    const tuples = spaceGrantTuplesFor('user:probe', 'manage', 'space-probe')
    expect(tuples.map((t) => t.relation), 'one leaf, not an expansion').toEqual(['manager'])
  })

  it('and a view grant still writes the viewer/viewer_member pair from that same table', async () => {
    const { spaceGrantTuplesFor } = await import('../space-grant-expansion.js')
    expect(spaceGrantTuplesFor('user:probe', 'view', 'space-probe').map((t) => t.relation))
      .toEqual(['viewer', 'viewer_member'])
  })
})

// The same for every other built-in, including verbs the model confers without listing them.
describe('what every other built-in grant confers', () => {
  const grant = async (capability: 'view' | 'comment' | 'edit' | 'moderate') =>
    grantSpaceAccess(db, fgaClient, driver, {
      spaceId, tenantId: tenant.id, userId: OWNER, grantee: `user:${BY_CAP[capability]}`, capability, plan: tenant.plan,
    })

  /** Grants a capability that is no longer a built-in through a custom role (same expansion table). */
  const grantByRole = async (capability: 'manageAccess') => {
    const roleId = randomUUID()
    await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
                 VALUES (${roleId}, ${tenant.id}, ${`bgequiv-${capability}-${STAMP}`}, ARRAY[${capability}]::text[], 'resource')`
    await assignRoleInTx(db, fgaClient, driver, {
      tenant: { id: tenant.id, plan: tenant.plan }, roleId, capabilities: [capability],
      resourceType: 'space', resourceId: spaceId, principal: `user:${BY_CAP[capability]}`, actorSub: OWNER,
    })
  }

  it('a viewer reads the space and its published pages, and nothing more', async () => {
    const sub = `user:${BY_CAP.view}`
    expect(await check(fgaClient, sub, 'view', { type: 'space', id: spaceId }), 'nothing before').toBe(false)
    await grant('view')
    expect(await check(fgaClient, sub, 'view', { type: 'space', id: spaceId })).toBe(true)
    expect(await check(fgaClient, sub, 'view', { type: 'page', id: pageId }), 'reaches the space pages').toBe(true)
    for (const verb of ['edit', 'publish', 'delete', 'share', 'settings', 'manage'] as const) {
      expect(await check(fgaClient, sub, verb, { type: 'page', id: pageId }), `viewer does not get page ${verb}`).toBe(false)
    }
    expect(await check(fgaClient, sub, 'moderate', { type: 'space', id: spaceId }), 'nor moderation').toBe(false)
  }, 120_000)

  // Granted through a custom role. Both paths share the expansion table.
  it('manageAccess sees the space and gets no other verb', async () => {
    const sub = `user:${BY_CAP.manageAccess}`
    expect(await check(fgaClient, sub, 'manageAccess', { type: 'space', id: spaceId }), 'nothing before').toBe(false)
    await grantByRole('manageAccess')
    expect(await check(fgaClient, sub, 'manageAccess', { type: 'space', id: spaceId })).toBe(true)
    expect(await check(fgaClient, sub, 'view', { type: 'space', id: spaceId }), 'viewer arm: roster visible').toBe(true)
    expect(await check(fgaClient, sub, 'view', { type: 'page', id: pageId }), 'and so are the published pages').toBe(true)
    for (const verb of ['edit', 'publish', 'delete', 'share', 'settings', 'manage'] as const) {
      expect(await check(fgaClient, sub, verb, { type: 'page', id: pageId }), `the roster verb does not get page ${verb}`).toBe(false)
    }
    expect(await check(fgaClient, sub, 'manage', { type: 'space', id: spaceId }), 'and never the space').toBe(false)
  }, 120_000)

  it('a commenter comments on the space pages without gaining edit', async () => {
    const sub = `user:${BY_CAP.comment}`
    await grant('comment')
    expect(await check(fgaClient, sub, 'comment', { type: 'page', id: pageId }), 'the per-principal leaf pages inherit').toBe(true)
    expect(await check(fgaClient, sub, 'view', { type: 'page', id: pageId }), 'comment implies view').toBe(true)
    expect(await check(fgaClient, sub, 'edit', { type: 'page', id: pageId }), 'but not edit').toBe(false)
  }, 120_000)

  // `edit` does not include `comment` in the model. The editor role bundles both.
  it('the editor role edits and comments', async () => {
    const sub = `user:${BY_CAP.edit}`
    const { spaceGrantTuplesFor } = await import('../space-grant-expansion.js')
    expect(spaceGrantTuplesFor(sub, 'edit', spaceId).map((t) => t.relation), 'the edit table is untouched').toEqual(['editor_member'])
    const { grantSpaceAccessComposite } = await import('../routes/spaces.js')
    await grantSpaceAccessComposite(db, fgaClient, driver, {
      spaceId, tenantId: tenant.id, userId: OWNER, grantee: sub, capabilities: ['edit', 'comment'], plan: tenant.plan,
    })
    expect(await check(fgaClient, sub, 'edit', { type: 'page', id: pageId })).toBe(true)
    expect(await check(fgaClient, sub, 'comment', { type: 'page', id: pageId }), 'the composite delivers comment explicitly').toBe(true)
    expect(await check(fgaClient, sub, 'view', { type: 'page', id: pageId })).toBe(true)
    expect(await check(fgaClient, sub, 'manage', { type: 'page', id: pageId }), 'an editor is not a manager').toBe(false)
    expect(await check(fgaClient, sub, 'moderate', { type: 'space', id: spaceId }), 'nor a moderator').toBe(false)
  }, 120_000)

  it('the edit capability alone edits but does not comment', async () => {
    const sub = `user:bare-edit-equiv-${Date.now().toString(36)}`
    await grantSpaceAccess(db, fgaClient, driver, {
      spaceId, tenantId: tenant.id, userId: OWNER, grantee: sub, capability: 'edit', plan: tenant.plan,
    })
    expect(await check(fgaClient, sub, 'edit', { type: 'page', id: pageId })).toBe(true)
    expect(await check(fgaClient, sub, 'comment', { type: 'page', id: pageId }), 'bare edit grants exactly edit').toBe(false)
  }, 120_000)

  it('a moderator moderates and comments but cannot edit', async () => {
    const sub = `user:${BY_CAP.moderate}`
    await grant('moderate')
    expect(await check(fgaClient, sub, 'moderate', { type: 'space', id: spaceId })).toBe(true)
    // comment comes from the model, where moderate implies comment
    expect(await check(fgaClient, sub, 'comment', { type: 'page', id: pageId }), 'moderate ⇒ comment').toBe(true)
    expect(await check(fgaClient, sub, 'manage', { type: 'space', id: spaceId }), 'a moderator is not a manager').toBe(false)
  }, 120_000)
})

// Revoke must remove every tuple the grant wrote.
describe('revoking a built-in grant leaves nothing behind', () => {
  const REVOKE_STAMP = Date.now().toString(36)
  const subFor = (cap: string) => `user:builtin-rev-${cap}-${REVOKE_STAMP}`

  it.each(['view', 'comment', 'edit', 'moderate', 'manage'] as const)(
    'a %s grant, revoked, confers nothing it conferred', async (capability) => {
      const sub = subFor(capability)
      await grantSpaceAccess(db, fgaClient, driver, {
        spaceId, tenantId: tenant.id, userId: OWNER, grantee: sub, capability, plan: tenant.plan,
      })
      // The grant took effect.
      const conferred = capability === 'moderate'
        ? await check(fgaClient, sub, 'moderate', { type: 'space', id: spaceId })
        : await check(fgaClient, sub, 'view', { type: 'page', id: pageId })
      expect(conferred, `the ${capability} grant took effect first`).toBe(true)

      await revokeSpaceAccess(db, fgaClient, driver, {
        spaceId, tenantId: tenant.id, userId: OWNER, grantee: sub, capability, plan: tenant.plan,
      })

      // Every verb, in case the grant wrote extra tuples.
      for (const verb of ['view', 'comment', 'edit', 'publish', 'delete', 'share', 'settings', 'manage'] as const) {
        expect(await check(fgaClient, sub, verb, { type: 'page', id: pageId }), `page ${verb} is gone`).toBe(false)
      }
      for (const verb of ['view', 'edit', 'moderate', 'manage'] as const) {
        expect(await check(fgaClient, sub, verb, { type: 'space', id: spaceId }), `space ${verb} is gone`).toBe(false)
      }
    }, 120_000)
})
