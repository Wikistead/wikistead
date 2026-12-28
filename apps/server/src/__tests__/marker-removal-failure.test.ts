// A request that lifts a lock or a trash marker fails when the permission store cannot do it, and a
// marker that is already missing never keeps the others in place.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, restorePage, setPageFrozen, setPagePrivate, trashPage, unsetPageFrozen, unsetPagePrivate } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const userId = 'dev-user'
let tenant: Tenant, db: TenantDb, spaceId: string

/** The real store, except that it cannot delete tuples of `relation`. */
const cannotDelete = (relation: string): OpenFgaClient => new Proxy(fgaClient, {
  get(target, prop) {
    if (prop === 'write') {
      return (body: { deletes?: { relation: string }[] }, ...rest: unknown[]) =>
        body.deletes?.some((t) => t.relation === relation)
          ? Promise.reject(Object.assign(new Error('store unavailable'), { statusCode: 503 }))
          : (target.write as (...a: unknown[]) => unknown).call(target, body, ...rest)
    }
    const v = Reflect.get(target, prop) as unknown
    return typeof v === 'function' ? v.bind(target) : v
  },
})

const markers = async (object: string, relation: string): Promise<string[]> =>
  ((await fgaClient.read({ object, relation })).tuples ?? []).map((t) => t.key!.user).sort()

const newPage = async (name: string): Promise<string> =>
  (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId, title: name, parentId: null })).id

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId, plan: tenant.plan, name: `markerfail-${Date.now().toString(36)}` })).id
}, 180_000)

afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId }).catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
}, 180_000)

describe('a marker the store cannot remove fails the request', () => {
  it('unsetPagePrivate', async () => {
    const pageId = await newPage('private')
    const args = { pageId, tenantId: tenant.id, userId }
    await setPagePrivate(db, fgaClient, driver, args)
    await expect(unsetPagePrivate(db, cannotDelete('private'), driver, args)).rejects.toThrow()
    await unsetPagePrivate(db, fgaClient, driver, args)
    expect(await markers(`page:${pageId}`, 'private')).toEqual([])
    await deletePage(db, fgaClient, driver, { pageId, userId })
  }, 120_000)

  it('unsetPageFrozen and a change of freeze level, which a retry completes', async () => {
    const pageId = await newPage('frozen')
    const args = { pageId, tenantId: tenant.id, userId }
    await setPageFrozen(db, fgaClient, { ...args, level: 'full' })
    await expect(unsetPageFrozen(db, cannotDelete('frozen'), args)).rejects.toThrow()
    await expect(setPageFrozen(db, cannotDelete('frozen'), { ...args, level: 'guests' })).rejects.toThrow()
    await unsetPageFrozen(db, fgaClient, args)
    await setPageFrozen(db, fgaClient, { ...args, level: 'guests' })
    await expect(setPageFrozen(db, cannotDelete('frozen_guests'), { ...args, level: 'full' })).rejects.toThrow()
    expect(await markers(`page:${pageId}`, 'frozen_guests')).toEqual(['share_link:*'])
    await unsetPageFrozen(db, fgaClient, args)
    expect(await markers(`page:${pageId}`, 'frozen')).toEqual([])
    await deletePage(db, fgaClient, driver, { pageId, userId })
  }, 120_000)
})

describe('a missing marker does not keep the other one', () => {
  it('restorePage', async () => {
    const pageId = await newPage('trashed')
    await trashPage(db, fgaClient, driver, { pageId, userId })
    await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'trashed', object: `page:${pageId}` }])
    await restorePage(db, fgaClient, driver, { pageId, userId })
    expect(await markers(`page:${pageId}`, 'trashed')).toEqual([])
    await deletePage(db, fgaClient, driver, { pageId, userId })
  }, 120_000)
})
