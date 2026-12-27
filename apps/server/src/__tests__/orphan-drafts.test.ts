import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples, writeTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createPage, publishPage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { listOrphanDrafts, requireTenantAdminOr404, claimOrphanDraft, reassignOrphanDraft, isOrphanPage } from '../routes/orphan-drafts.js'
import { sweepExpiredClaims } from '../scripts/orphan-claim-sweep.js'
import type { Tenant } from '@wikistead/types'

const NEW_OWNER = 'orphan-new-owner-sub'
const canManage = async (sub: string, pageId: string) =>
  (await fgaClient.check({ user: `user:${sub}`, relation: 'manage_direct', object: `page:${pageId}` })).allowed === true

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))

let db: TenantDb
let spaceId: string
const pageIds: string[] = []

async function mkPage(title: string): Promise<string> {
  // createPage writes only dev-user's `manage` tuple, which is the private draft state.
  const p = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title })
  pageIds.push(p.id)
  return p.id
}

const ids = async () => (await listOrphanDrafts(db, fgaClient, { tenantId: TENANT })).map((o) => o.id)

beforeAll(async () => {
  await driver.ensureIndex()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `orphan-sp-${Date.now().toString(36)}` })).id
  // A second member to reassign to.
  await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${TENANT}, ${NEW_OWNER}, 'member') ON CONFLICT (tenant_id, sub) DO NOTHING`
}, 30_000)

afterAll(async () => {
  for (const id of pageIds) {
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await admin`DELETE FROM orphan_claims WHERE tenant_id = ${TENANT}`.catch(() => {})
  // Delete only this file's rows: other test files share tenant_dev's audit chain.
  const targets = pageIds.map((id) => `page:${id}`)
  await admin`DELETE FROM audit_log WHERE tenant_id = ${TENANT} AND target = ANY(${targets})`.catch(() => {})
  await admin`DELETE FROM audit_outbox WHERE tenant_id = ${TENANT} AND target = ANY(${targets})`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${NEW_OWNER}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('listOrphanDrafts (read side)', () => {
  it('lists a draft whose creator tuple is gone (zero live grants) as an orphan', async () => {
    const orphan = await mkPage('orphan-zero-grant')
    await deleteObjectTuples(fgaClient, `page:${orphan}`) // simulate creator deletion
    expect(await ids()).toContain(orphan)
  })

  it('lists a draft whose only grant points at a NON-member (deleted creator) as an orphan', async () => {
    const orphan = await mkPage('orphan-stale-grant')
    await deleteObjectTuples(fgaClient, `page:${orphan}`)
    // A grant to a non-member does not make the draft reachable.
    await writeTuples(fgaClient, [{ user: 'user:ghost-deleted-creator', relation: 'manage_direct', object: `page:${orphan}` }])
    expect(await ids()).toContain(orphan)
  })

  it('does not list a draft a live member can still reach', async () => {
    const live = await mkPage('live-creator') // keeps dev-user's manage tuple
    const result = await ids()
    expect(result).not.toContain(live)
    // A live member who only holds view also counts.
    const shared = await mkPage('live-viewer')
    await deleteObjectTuples(fgaClient, `page:${shared}`)
    await writeTuples(fgaClient, [{ user: 'user:dev-user', relation: 'view_direct', object: `page:${shared}` }])
    expect(await ids()).not.toContain(shared)
  })

  it('does not list a published page', async () => {
    const pub = await mkPage('published-not-orphan')
    await admin`UPDATE pages SET ydoc = ${ydoc('# pub\n')} WHERE id = ${pub}`
    await publishPage(db, fgaClient, driver, storage, { pageId: pub, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    // A published page is never an orphan, even without grants.
    await deleteObjectTuples(fgaClient, `page:${pub}`)
    expect(await ids()).not.toContain(pub)
  })
})

async function mkOrphan(title: string): Promise<string> {
  const id = await mkPage(title)
  await deleteObjectTuples(fgaClient, `page:${id}`) // creator gone
  return id
}

describe('claimOrphanDraft', () => {
  it('grants the admin a temporary manage grant on a real orphan', async () => {
    const id = await mkOrphan('claim-ok')
    const r = await claimOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user' })
    expect(r.pageId).toBe(id)
    expect(await canManage('dev-user', id)).toBe(true) // the admin can now read it
    expect(await isOrphanPage(db, fgaClient, id)).toBe(false) // claimed, so no longer orphaned
  })


  it('refuses to claim a live private page with 404', async () => {
    const live = await mkPage('claim-live-denied') // dev-user keeps manage
    await expect(claimOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: live, adminSub: 'dev-user' }))
      .rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('reassignOrphanDraft (hand off + revoke admin)', () => {
  it('grants the new owner, revokes the admin\'s grant and clears the claim', async () => {
    const id = await mkOrphan('reassign-ok')
    await claimOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user' })
    await reassignOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user', newOwnerSub: NEW_OWNER })
    expect(await canManage(NEW_OWNER, id)).toBe(true)
    expect(await canManage('dev-user', id)).toBe(false)
    const [row] = await admin`SELECT 1 FROM orphan_claims WHERE tenant_id = ${TENANT} AND page_id = ${id}`
    expect(row).toBeUndefined() // claim cleared
  })

  it('rejects reassign to a non-member', async () => {
    const id = await mkOrphan('reassign-nonmember')
    await claimOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user' })
    await expect(reassignOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user', newOwnerSub: 'not-a-member-xyz' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'not_a_member' })
  })

  it('rejects reassign without an active claim with 404', async () => {
    const id = await mkOrphan('reassign-noclaim')
    await expect(reassignOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user', newOwnerSub: NEW_OWNER }))
      .rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('sweepExpiredClaims', () => {
  it('revokes an expired claim grant and returns the page to orphan', async () => {
    const id = await mkOrphan('sweep-ttl')
    await claimOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user' })
    expect(await canManage('dev-user', id)).toBe(true)
    await admin`UPDATE orphan_claims SET expires_at = now() - interval '1 second' WHERE tenant_id = ${TENANT} AND page_id = ${id}`
    const n = await sweepExpiredClaims(admin, fgaClient)
    expect(n).toBeGreaterThanOrEqual(1)
    expect(await canManage('dev-user', id)).toBe(false) // temporary grant revoked
    expect(await isOrphanPage(db, fgaClient, id)).toBe(true) // claimable again
  })

  it('keeps the claim when the grant could not be revoked, and succeeds on the next run', async () => {
    const id = await mkOrphan('sweep-store-down')
    await claimOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user' })
    await admin`UPDATE orphan_claims SET expires_at = now() - interval '1 second' WHERE tenant_id = ${TENANT} AND page_id = ${id}`
    const down = { write: async () => { throw new Error('connect ECONNREFUSED') } } as unknown as typeof fgaClient
    await expect(sweepExpiredClaims(admin, down)).rejects.toThrow(/could not revoke/)
    expect(await admin`SELECT 1 FROM orphan_claims WHERE tenant_id = ${TENANT} AND page_id = ${id}`).toHaveLength(1)
    expect(await canManage('dev-user', id)).toBe(true)

    await sweepExpiredClaims(admin, fgaClient)
    expect(await admin`SELECT 1 FROM orphan_claims WHERE tenant_id = ${TENANT} AND page_id = ${id}`).toHaveLength(0)
    expect(await canManage('dev-user', id)).toBe(false)
  })

  it('ends a claim whose grant is already gone', async () => {
    const id = await mkOrphan('sweep-grant-gone')
    await claimOrphanDraft(db, fgaClient, { tenantId: TENANT, pageId: id, adminSub: 'dev-user' })
    await deleteObjectTuples(fgaClient, `page:${id}`)
    await admin`UPDATE orphan_claims SET expires_at = now() - interval '1 second' WHERE tenant_id = ${TENANT} AND page_id = ${id}`
    await sweepExpiredClaims(admin, fgaClient)
    expect(await admin`SELECT 1 FROM orphan_claims WHERE tenant_id = ${TENANT} AND page_id = ${id}`).toHaveLength(0)
  })
})

describe('requireTenantAdminOr404', () => {
  it('rejects a non-admin with 404, not 403', async () => {
    await expect(requireTenantAdminOr404(fgaClient, 'orphan-stranger-nonadmin', TENANT))
      .rejects.toMatchObject({ statusCode: 404 })
  })

  it('admits a tenant#admin (dev-user)', async () => {
    await expect(requireTenantAdminOr404(fgaClient, 'dev-user', TENANT)).resolves.toBeUndefined()
  })
})
