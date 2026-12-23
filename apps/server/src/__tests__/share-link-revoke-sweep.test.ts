// A faulty FGA client forces the delete-failure path. The sweep must finish marked revocations and never
// touch unmarked active links.
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, checkRelation, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, setPagePrivate } from '../routes/pages.js'
import { createShareLink, revokeResourceShareLinks, sweepShareLinkRevokeFailures } from '../routes/share-links.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()

// An FGA client whose writes always fail with a non-"did not exist" error. DB reads use the real `db`,
// and the link's real tuple is untouched, so it stays live.
const faultyFga = { write: async () => { throw new Error('fga unavailable (injected)') } } as unknown as OpenFgaClient

let tenant: Tenant
let db: TenantDb
let spaceId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'revoke-sweep-space' })
  spaceId = space.id
})
afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' })
  await db.release()
  await pool.end()
})

async function markerState(id: string) {
  const [row] = await db.sql<{ revoked_at: Date | null; revoke_failed_at: Date | null }[]>`
    SELECT revoked_at, revoke_failed_at FROM share_links WHERE id = ${id}`
  return row
}
const linkLive = (linkId: string, pageId: string) =>
  checkRelation(fgaClient, `share_link:${linkId}`, 'view', { type: 'page', id: pageId })

describe('share-link revoke failure and sweep', () => {
  it('records revoke_failed_at when the FGA delete fails, leaving the link live and recoverable', async () => {
    const page = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'p-fail' })
    const link = await createShareLink(db, fgaClient, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', resource: { type: 'page', id: page.id }, capability: 'view', expiresInSeconds: null })
    expect(await linkLive(link.id, page.id)).toBe(true)

    // Revoke with the faulty client: the delete fails and the failure is recorded.
    const { revoked, failed } = await revokeResourceShareLinks(db, faultyFga, { type: 'page', id: page.id }, tenant.id, 'dev-user')
    expect(revoked).toEqual([])
    expect(failed).toEqual([link.id])

    const st = await markerState(link.id)
    expect(st.revoke_failed_at).not.toBeNull() // durable marker set
    expect(st.revoked_at).toBeNull()           // not yet revoked
    expect(await linkLive(link.id, page.id)).toBe(true) // still live in FGA until the sweep runs

    // The sweep (with the real FGA client) retries and completes the revoke.
    const healed = await sweepShareLinkRevokeFailures(fgaClient)
    expect(healed).toBeGreaterThanOrEqual(1)
    const after = await markerState(link.id)
    expect(after.revoked_at).not.toBeNull()   // revoke completed
    expect(after.revoke_failed_at).toBeNull() // marker cleared
    expect(await linkLive(link.id, page.id)).toBe(false) // FGA tuple gone
  })

  it('does not revoke an active, unmarked link on a private page', async () => {
    const page = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'p-legit' })
    await setPagePrivate(db, fgaClient, driver, { tenantId: tenant.id, pageId: page.id, userId: 'dev-user', plan: tenant.plan })
    // An active link on a private page with no failure marker, which the sweep must not touch.
    const link = await createShareLink(db, fgaClient, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', resource: { type: 'page', id: page.id }, capability: 'view', expiresInSeconds: null })
    expect((await markerState(link.id)).revoke_failed_at).toBeNull()

    await sweepShareLinkRevokeFailures(fgaClient)

    const st = await markerState(link.id)
    expect(st.revoked_at).toBeNull()        // untouched: the sweep only processes marked links
    expect(st.revoke_failed_at).toBeNull()
    expect(await linkLive(link.id, page.id)).toBe(true) // still live
  })

  it('completes the revoke when the tuple is already gone', async () => {
    const page = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'p-idem' })
    const link = await createShareLink(db, fgaClient, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', resource: { type: 'page', id: page.id }, capability: 'view', expiresInSeconds: null })
    // A previous partial failure: marker set, tuple already gone.
    await db.sql`UPDATE share_links SET revoke_failed_at = now() WHERE id = ${link.id}`
    await deleteTuples(fgaClient, [{ user: `share_link:${link.id}`, relation: 'view_direct', object: `page:${page.id}` }])

    const healed = await sweepShareLinkRevokeFailures(fgaClient)
    expect(healed).toBeGreaterThanOrEqual(1)
    const st = await markerState(link.id)
    expect(st.revoked_at).not.toBeNull()   // "did not exist" counts as cleared
    expect(st.revoke_failed_at).toBeNull()

    // A rerun skips this link (revoked_at is set).
    await sweepShareLinkRevokeFailures(fgaClient)
    expect((await markerState(link.id)).revoked_at).not.toBeNull()
  })
})
