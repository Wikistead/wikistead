import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check } from '@wikistead/authz'
import { createSpace, deleteSpace, grantSpaceAccess, revokeSpaceAccess, grantSpaceAccessComposite, revokeSpaceAccessComposite } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { ledgerRows } from './helpers/expect-ledger.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''
const subs: string[] = []
// The routes refuse a principal with no members row, so seat each sub first.
const sub = async (n: string) => {
  const s = `cg-${n}-${STAMP}`
  subs.push(s)
  await seatMembers(adminPool, TENANT, [s])
  return `user:${s}`
}

const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `cg-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `cg-${STAMP}` })).id
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
}, 120_000)

afterAll(async () => {
  await unseatMembers(adminPool, TENANT, subs)
  await adminPool`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await adminPool`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

const rowsOf = (principal: string) => adminPool<{ id: string; builtin_capability: string | null; origin: string; owned_capabilities: string[] }[]>`
  SELECT id, builtin_capability, origin, owned_capabilities FROM role_assignments
  WHERE resource_type = 'space' AND resource_id = ${spaceId} AND principal = ${principal} ORDER BY builtin_capability`
const composite = (principal: string, caps: string[]) =>
  grantSpaceAccessComposite(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: principal, capabilities: caps, plan: 'business' })

describe('the editor-noun composite grant', () => {
  it('grants one row per capability, each revocable on its own', async () => {
    const p = await sub('pair')
    await composite(p, ['edit', 'comment'])
    const rows = await rowsOf(p)
    expect(rows.map((r) => r.builtin_capability)).toEqual(['comment', 'edit'])
    for (const r of rows) {
      expect(r.origin).toBe('manual')
      expect(r.owned_capabilities, 'a built-in row never exceeds its single capability').toEqual([r.builtin_capability])
    }
    expect(await check(fgaClient, p, 'edit', { type: 'page', id: pageId })).toBe(true)
    expect(await check(fgaClient, p, 'comment', { type: 'page', id: pageId })).toBe(true)
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'edit', plan: 'business' })
    expect((await rowsOf(p)).map((r) => r.builtin_capability)).toEqual(['comment'])
    expect(await check(fgaClient, p, 'edit', { type: 'page', id: pageId })).toBe(false)
    expect(await check(fgaClient, p, 'comment', { type: 'page', id: pageId }), 'comment survives the edit revoke').toBe(true)
  }, 120_000)

  it('is idempotent per capability and fills in a missing one', async () => {
    const p = await sub('idem')
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'comment', plan: 'business' })
    await composite(p, ['edit', 'comment'])
    expect((await rowsOf(p)).map((r) => r.builtin_capability)).toEqual(['comment', 'edit'])
    await composite(p, ['edit', 'comment']) // full duplicate
    expect((await rowsOf(p)).map((r) => r.builtin_capability), 'still exactly two rows').toEqual(['comment', 'edit'])
  }, 120_000)

  it('grants only the named capability for the singular form', async () => {
    const p = await sub('bare')
    const res = await app.inject({
      method: 'POST', url: `/spaces/${spaceId}/access`, headers: dev,
      payload: { grantee: p, relation: 'edit' },
    })
    expect(res.statusCode).toBe(204)
    expect((await rowsOf(p)).map((r) => r.builtin_capability), 'one row, edit only').toEqual(['edit'])
  }, 120_000)

  it('replaces the principal\'s other role and keeps both capabilities', async () => {
    const p = await sub('sweep')
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'view', plan: 'business' })
    const res = await app.inject({
      method: 'POST', url: `/spaces/${spaceId}/access`, headers: dev,
      payload: { grantee: p, relations: ['edit', 'comment'] },
    })
    expect(res.statusCode).toBe(204)
    const rows = await rowsOf(p)
    expect(rows.map((r) => r.builtin_capability), 'view replaced, both kept').toEqual(['comment', 'edit'])
  }, 120_000)

  it('audits one event per capability', async () => {
    const p = await sub('audit')
    const count = async () => Number((await adminPool<{ n: string }[]>`
      SELECT (SELECT count(*) FROM audit_log    WHERE tenant_id = ${TENANT} AND action = 'space.access_granted' AND target = ${`space:${spaceId}`})
           + (SELECT count(*) FROM audit_outbox WHERE tenant_id = ${TENANT} AND action = 'space.access_granted' AND target = ${`space:${spaceId}`}) AS n`)[0]!.n)
    const before = await count()
    await composite(p, ['edit', 'comment'])
    // ledgerRows() is zero when no audit ledger is composed in.
    expect((await count()) - before, 'two audit events for one noun add').toBe(ledgerRows(2))
  }, 120_000)
})

// relations[] accepts only defined bundles, so an arbitrary list cannot bypass one-role-per-principal.
describe('composite allowlist', () => {
  it('rejects a non-bundle relations[] with 400 and writes nothing', async () => {
    const p = await sub('freeform')
    for (const relations of [['view', 'comment', 'edit', 'moderate', 'manage'], ['view'], ['edit', 'manage'], ['comment']]) {
      const res = await app.inject({
        method: 'POST', url: `/spaces/${spaceId}/access`, headers: dev,
        payload: { grantee: p, relations },
      })
      expect(res.statusCode, relations.join('+')).toBe(400)
    }
    expect((await rowsOf(p)).length, 'nothing written').toBe(0)
  }, 120_000)

  it('accepts the editor bundle in either order', async () => {
    const p = await sub('order')
    const res = await app.inject({
      method: 'POST', url: `/spaces/${spaceId}/access`, headers: dev,
      payload: { grantee: p, relations: ['comment', 'edit'] },
    })
    expect(res.statusCode).toBe(204)
    expect((await rowsOf(p)).map((r) => r.builtin_capability)).toEqual(['comment', 'edit'])
  }, 120_000)
})

// Revoking a bundle removes every capability in one transaction, or none.
describe('composite revoke', () => {
  const canComment = (p: string) => check(fgaClient, p, 'comment', { type: 'page', id: pageId })
  const canEdit = (p: string) => check(fgaClient, p, 'edit', { type: 'page', id: pageId })

  it('removes both rows and both leaves with one DELETE', async () => {
    const p = await sub('rev-both')
    await composite(p, ['edit', 'comment'])
    expect(await canEdit(p)).toBe(true)
    expect(await canComment(p)).toBe(true)

    const res = await app.inject({
      method: 'DELETE', url: `/spaces/${spaceId}/access`, headers: dev,
      payload: { grantee: p, relations: ['edit', 'comment'] },
    })
    expect(res.statusCode).toBe(200)
    expect((await rowsOf(p)).length, 'no rows left').toBe(0)
    expect(await canEdit(p)).toBe(false)
    expect(await canComment(p), 'comment removed').toBe(false)
  }, 120_000)

  it('deletes all capabilities in a single FGA write', async () => {
    // Revoking one capability at a time could leave a half-revoked state.
    const p = await sub('rev-onewrite')
    await composite(p, ['edit', 'comment'])
    let writes = 0
    const counting = new Proxy(fgaClient, {
      get: (t, prop, recv) => prop === 'write'
        ? async (...a: unknown[]) => { writes++; return (Reflect.get(t, prop, recv) as (...x: unknown[]) => Promise<unknown>).apply(t, a) }
        : Reflect.get(t, prop, recv),
    })
    await revokeSpaceAccessComposite(db, counting, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capabilities: ['edit', 'comment'], plan: 'business',
    })
    expect(writes, 'one write for the whole bundle').toBe(1)
    expect((await rowsOf(p)).length).toBe(0)
    expect(await canComment(p)).toBe(false)
  }, 120_000)

  it('rolls back completely when the revoke fails', async () => {
    // The failure is injected at the FGA delete, which runs last inside the transaction.
    const p = await sub('rev-rollback')
    await composite(p, ['edit', 'comment'])
    const spy = { calls: 0 }
    // A proxy, because a spread would lose the client's prototype methods.
    const broken = new Proxy(fgaClient, {
      get: (t, prop, recv) => prop === 'write'
        ? async () => { spy.calls++; throw new Error('FGA down') }
        : Reflect.get(t, prop, recv),
    })
    await expect(revokeSpaceAccessComposite(db, broken, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capabilities: ['edit', 'comment'], plan: 'business',
    })).rejects.toThrow()
    expect(spy.calls, 'the injected failure was reached').toBeGreaterThan(0)
    expect((await rowsOf(p)).map((r) => r.builtin_capability), 'both rows rolled back').toEqual(['comment', 'edit'])
    expect(await canEdit(p), 'and access is untouched').toBe(true)
    expect(await canComment(p)).toBe(true)

    await revokeSpaceAccessComposite(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capabilities: ['edit', 'comment'], plan: 'business',
    })
    expect((await rowsOf(p)).length).toBe(0)
  }, 120_000)

  it('removes a legacy comment leaf that has no row', async () => {
    const p = await sub('rev-rowless')
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'edit', plan: 'business' })
    // Legacy shape: a comment leaf with no row of its own.
    const { writeTuples } = await import('@wikistead/authz')
    await writeTuples(fgaClient, [{ user: p, relation: 'commenter', object: `space:${spaceId}` }])
    expect(await canComment(p)).toBe(true)
    await revokeSpaceAccessComposite(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capabilities: ['edit', 'comment'], plan: 'business',
    })
    expect(await canComment(p), 'untracked comment leaf removed').toBe(false)
    expect(await canEdit(p)).toBe(false)
  }, 120_000)

  it('removes the leaf of a comment row that owns nothing', async () => {
    // A comment row can have owned_capabilities = [] when its leaf already existed (an older backfill
    // wrote such rows), and the revoke must still delete that leaf.
    const p = await sub('rev-unowned')
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'edit', plan: 'business' })
    const { writeTuples } = await import('@wikistead/authz')
    await writeTuples(fgaClient, [{ user: p, relation: 'commenter', object: `space:${spaceId}` }])
    await adminPool`INSERT INTO role_assignments (id, tenant_id, role_id, builtin_capability, resource_type, resource_id, principal, owned_capabilities, origin)
      VALUES (gen_random_uuid()::text, ${TENANT}, NULL, 'comment', 'space', ${spaceId}, ${p}, ${[]}, 'manual')`
    expect(await canComment(p)).toBe(true)

    await revokeSpaceAccessComposite(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capabilities: ['edit', 'comment'], plan: 'business',
    })
    expect((await rowsOf(p)).length).toBe(0)
    expect(await canComment(p), 'comment leaf removed').toBe(false)
  }, 120_000)

  it('does not abort when one capability\'s leaf is already gone', async () => {
    // Deleting a missing tuple is an FGA error and would roll back the whole transaction.
    const p = await sub('rev-halfgrant')
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'edit', plan: 'business' })
    expect(await canEdit(p)).toBe(true)
    expect(await canComment(p), 'no comment grant').toBe(false)

    await revokeSpaceAccessComposite(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capabilities: ['edit', 'comment'], plan: 'business',
    })
    expect((await rowsOf(p)).length, 'the edit row is gone').toBe(0)
    expect(await canEdit(p)).toBe(false)
  }, 120_000)

  it('keeps a comment leaf that a custom role still confers', async () => {
    const p = await sub('rev-covered')
    const roleId = `cg-role-${STAMP}`
    await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${TENANT}, ${`cg-cov-${STAMP}`}, ARRAY['comment']::text[], 'resource')
      ON CONFLICT (id) DO NOTHING`
    try {
      // Inserted directly: the API now replaces other manual roles on every add, but older data can
      // still hold a custom role alongside a built-in grant.
      await composite(p, ['edit', 'comment'])
      await adminPool`INSERT INTO role_assignments (id, tenant_id, role_id, builtin_capability, resource_type, resource_id, principal, owned_capabilities, origin)
        VALUES (gen_random_uuid()::text, ${TENANT}, ${roleId}, NULL, 'space', ${spaceId}, ${p}, ${[]}, 'manual')`
      await revokeSpaceAccessComposite(db, fgaClient, app.searchDriver, {
        spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capabilities: ['edit', 'comment'], plan: 'business',
      })
      expect(await canEdit(p), 'edit removed').toBe(false)
      expect(await canComment(p), 'the role still confers comment').toBe(true)
    } finally {
      await adminPool`DELETE FROM role_assignments WHERE resource_id = ${spaceId} AND principal = ${p}`.catch(() => {})
      await adminPool`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
    }
  }, 120_000)

  it('rejects a free-form relations[] with 400 and removes nothing', async () => {
    const p = await sub('rev-freeform')
    await composite(p, ['edit', 'comment'])
    for (const relations of [['edit'], ['edit', 'manage'], ['view', 'comment']]) {
      const res = await app.inject({ method: 'DELETE', url: `/spaces/${spaceId}/access`, headers: dev, payload: { grantee: p, relations } })
      expect(res.statusCode, relations.join('+')).toBe(400)
    }
    expect((await rowsOf(p)).length, 'nothing removed').toBe(2)
  }, 120_000)

  it('revokes only one capability with the singular form', async () => {
    const p = await sub('rev-single')
    await composite(p, ['edit', 'comment'])
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'edit', plan: 'business' })
    expect(await canEdit(p)).toBe(false)
    expect(await canComment(p), 'comment kept').toBe(true)
  }, 120_000)
})
