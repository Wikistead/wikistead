import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createPage, deletePage, trashPage, permanentlyDeletePage, restorePage, listSpaceTrash, resolveDeleteMode } from '../routes/pages.js'
import { onDomainEvent } from '@wikistead/events'
import { resolveEntitlements } from '@wikistead/entitlements'
import type { Tenant } from '@wikistead/types'
import { ledgerRows } from './helpers/expect-ledger.js'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)

let tenant: Tenant
let db: TenantDb
let spaceId: string
const EDITOR = 'delmodesrv-editor'
const grants: { user: string; relation: string; object: string }[] = []
const pages: string[] = []

const setTenantMode = (v: string) =>
  admin`INSERT INTO tenant_settings (tenant_id, delete_mode) VALUES (${tenant.id}, ${v})
        ON CONFLICT (tenant_id) DO UPDATE SET delete_mode = ${v}`
const setSpaceMode = (v: string | null) => admin`UPDATE spaces SET delete_mode = ${v} WHERE id = ${spaceId}`

const newPage = async (title: string): Promise<string> => {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })
  pages.push(p.id)
  return p.id
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  // Seeded directly to avoid coupling to createSpace's creation policy.
  const [row] = await admin<[{ id: string }]>`
    INSERT INTO spaces (tenant_id, name) VALUES (${tenant.id}, 'delmodesrv') RETURNING id
  `
  spaceId = row.id
  grants.push(
    { user: `tenant:${tenant.id}`, relation: 'tenant', object: `space:${spaceId}` },
    { user: 'user:dev-user', relation: 'manager', object: `space:${spaceId}` },
    { user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceId}` },
  )
  await writeTuples(fgaClient, grants)
}, 60_000)

afterAll(async () => {
  await setTenantMode('trash_only')
  for (const id of pages) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteTuples(fgaClient, grants).catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await db.release()
  await pool.end()
  await admin.end()
}, 60_000)

describe('delete_mode resolution', () => {
  it('space NULL inherits the tenant value, a space override wins and the default is trash_only', async () => {
    await setTenantMode('trash_only')
    await setSpaceMode(null)
    expect(await resolveDeleteMode(db, spaceId)).toBe('trash_only')
    await setTenantMode('both')
    expect(await resolveDeleteMode(db, spaceId)).toBe('both')
    await setSpaceMode('direct_only')
    expect(await resolveDeleteMode(db, spaceId)).toBe('direct_only') // space override
    await setSpaceMode(null)
    await setTenantMode('trash_only')
    expect(await resolveDeleteMode(db, spaceId)).toBe('trash_only')
  })
})

describe('the mode never widens who may delete', () => {
  it('an editor is refused on both pathways in every mode', async () => {
    const id = await newPage('delmodesrv-who')
    for (const mode of ['trash_only', 'both', 'direct_only']) {
      await setSpaceMode(mode)
      // The authz refusal comes first in every mode. Permanent delete answers 404.
      await expect(trashPage(db, fgaClient, driver, { pageId: id, userId: EDITOR })).rejects.toMatchObject({ statusCode: 403 })
      await expect(permanentlyDeletePage(db, fgaClient, driver, { pageId: id, userId: EDITOR })).rejects.toMatchObject({ statusCode: 404 })
    }
    await setSpaceMode(null)
    // page still exists
    const [row] = await db.sql<[{ id: string }?]>`SELECT id FROM pages WHERE id = ${id}`
    expect(row?.id).toBe(id)
  })

  it('an unauthorized caller on a missing page gets the same refusal in every mode', async () => {
    for (const mode of ['trash_only', 'direct_only']) {
      await setSpaceMode(mode)
      await expect(trashPage(db, fgaClient, driver, { pageId: '00000000-0000-4000-8000-00000000abcd', userId: EDITOR })).rejects.toMatchObject({ statusCode: 403 })
      await expect(permanentlyDeletePage(db, fgaClient, driver, { pageId: '00000000-0000-4000-8000-00000000abcd', userId: EDITOR })).rejects.toMatchObject({ statusCode: 404 })
    }
    await setSpaceMode(null)
  })
})

describe('per-mode pathway enforcement', () => {
  it("under trash_only direct delete 400s even for a manager and trash works", async () => {
    await setSpaceMode('trash_only')
    const id = await newPage('delmodesrv-trashonly')
    await expect(permanentlyDeletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 400, reason: 'delete_mode' })
    await trashPage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })
    const trash = await listSpaceTrash(db, fgaClient, { spaceId, userId: 'dev-user' })
    expect(trash.some((e) => e.id === id)).toBe(true)
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }) // purging trash is allowed under trash_only
    await setSpaceMode(null)
  })

  it('under direct_only trash 400s and direct delete emits the event and audit', async () => {
    await setSpaceMode('direct_only')
    const id = await newPage('delmodesrv-directonly')
    await expect(trashPage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 400, reason: 'delete_mode' })
    const events: string[] = []
    const off = onDomainEvent((e) => { if ((e as { pageId?: string }).pageId === id) events.push(e.type) })
    const outboxBefore = Number((await admin`SELECT count(*)::int AS n FROM audit_outbox WHERE tenant_id = ${tenant.id} AND action = 'page.purged'`)[0]!.n)
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })
    off()
    expect(events).toContain('page.deleted')
    const [row] = await db.sql<[{ id: string }?]>`SELECT id FROM pages WHERE id = ${id}`
    expect(row).toBeUndefined()
    // Audit goes through audit_outbox: one row if entitled, unchanged without a ledger.
    const outboxAfter = Number((await admin`SELECT count(*)::int AS n FROM audit_outbox WHERE tenant_id = ${tenant.id} AND action = 'page.purged'`)[0]!.n)
    // Requires both a registered ledger and an entitled plan.
    expect(outboxAfter - outboxBefore).toBe(ledgerRows(resolveEntitlements(tenant.plan).auditLog ? 1 : 0))
    await setSpaceMode(null)
  })

  it('under both, the manager can use either pathway', async () => {
    await setSpaceMode('both')
    const a = await newPage('delmodesrv-both-a')
    const b = await newPage('delmodesrv-both-b')
    await trashPage(db, fgaClient, driver, { pageId: a, userId: 'dev-user' })
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: a, userId: 'dev-user' })
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: b, userId: 'dev-user' })
    await setSpaceMode(null)
  })

  it('permanent delete of a trashed root purges it', async () => {
    await setSpaceMode('both')
    const id = await newPage('delmodesrv-trashed-direct')
    await trashPage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })
    const [row] = await db.sql<[{ id: string }?]>`SELECT id FROM pages WHERE id = ${id}`
    expect(row).toBeUndefined()
    await setSpaceMode(null)
  })

  it('existing trash stays listable and restorable under direct_only', async () => {
    await setSpaceMode('trash_only')
    const id = await newPage('delmodesrv-strand')
    await trashPage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })
    await setSpaceMode('direct_only')
    const trash = await listSpaceTrash(db, fgaClient, { spaceId, userId: 'dev-user' })
    expect(trash.some((e) => e.id === id)).toBe(true) // listed
    const { reparented } = await restorePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' })
    expect(typeof reparented).toBe('boolean') // restorable
    const [row] = await db.sql<[{ deleted_root_id: string | null }?]>`SELECT deleted_root_id FROM pages WHERE id = ${id}`
    expect(row?.deleted_root_id).toBeNull()
    await setSpaceMode(null)
  })
})
