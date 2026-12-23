// Anonymous reads are authorised by the `view_base@user:*` tuple alone, so a swallowed delete error
// leaves the page readable.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check } from '@wikistead/authz'
import { onDomainEvent } from '@wikistead/events'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace, setSpacePublic, unsetSpacePublic } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, setPagePublic, unsetPagePublic, setPagePrivate, movePage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
const pages: string[] = []
const spaces: string[] = []

// A client that cannot write, as when the store is unavailable or the model changed.
const refusing = () => Object.assign(Object.create(Object.getPrototypeOf(fgaClient) as object), fgaClient, {
  write: async () => { throw new Error('the permission store is unavailable') },
}) as typeof fgaClient

// Refuses only deletes, to reach removals that run after a successful write (setPagePrivate).
const refusingDeletes = () => Object.assign(Object.create(Object.getPrototypeOf(fgaClient) as object), fgaClient, {
  write: async (body: { deletes?: unknown[] }, ...rest: unknown[]) => {
    if (body?.deletes?.length) throw new Error('the permission store is unavailable')
    return (fgaClient.write as (b: unknown, ...r: unknown[]) => Promise<unknown>).call(fgaClient, body, ...rest)
  },
}) as typeof fgaClient

async function freshPublicPage(tag: string): Promise<string> {
  const { id } = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `pgr-${tag}-${STAMP}` })
  pages.push(id)
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  await setPagePublic(db, fgaClient, app.searchDriver, { pageId: id, tenantId: TENANT, userId: OWNER, plan: 'business' })
  return id
}

const anyoneCanRead = (pageId: string) => check(fgaClient, 'user:anonymous', 'view', { type: 'page', id: pageId })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `pgr-${STAMP}` })).id
}, 180_000)

afterAll(async () => {
  for (const id of pages.reverse()) await deletePage(db, fgaClient, app.searchDriver, { pageId: id, userId: OWNER }).catch(() => {})
  for (const id of spaces) await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: id, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  for (const id of pages) await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

async function eventsDuring(fn: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = []
  const off = onDomainEvent((e) => { if (e.type === 'page.made_non_public' || e.type === 'page.made_private') seen.push(e.type) })
  try { await fn().catch(() => {}) } finally { off() }
  return seen
}

describe('a refused removal is not reported as success', () => {
  it('unsetPagePublic fails and emits no event', async () => {
    const pageId = await freshPublicPage('unset')
    expect(await anyoneCanRead(pageId), 'public to begin with').toBe(true)

    const events = await eventsDuring(() =>
      unsetPagePublic(db, refusing(), app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, plan: 'business' }))

    expect(await anyoneCanRead(pageId), 'still public').toBe(true)
    expect(events, 'no event for a removal that did not happen').toEqual([])
    await expect(
      unsetPagePublic(db, refusing(), app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, plan: 'business' }),
      'and the call itself fails',
    ).rejects.toThrow()
  }, 180_000)

  it('setPagePrivate fails when the public grant cannot be removed', async () => {
    // Delete-only refusal: the marker write must succeed for the strip to run.
    const pageId = await freshPublicPage('private')
    const events = await eventsDuring(() =>
      setPagePrivate(db, refusingDeletes(), app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, plan: 'business' }))

    expect(await anyoneCanRead(pageId), 'the grant survived, so anyone can still read it').toBe(true)
    expect(events, 'and nothing called it private').toEqual([])
    await expect(
      setPagePrivate(db, refusingDeletes(), app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, plan: 'business' }),
      'the call fails',
    ).rejects.toThrow(/public grant/i)
  }, 180_000)

  it('unsetSpacePublic fails when the space grant survives', async () => {
    // This one tuple opens every non-private published page in the space.
    const openSpace = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `pgr-space-${STAMP}` })).id
    spaces.push(openSpace)
    const { id: pageId } = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: openSpace, userId: OWNER, title: `pgr-inspace-${STAMP}` })
    pages.push(pageId)
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
    await setSpacePublic(db, fgaClient, app.searchDriver, { spaceId: openSpace, tenantId: TENANT, userId: OWNER, plan: 'business' })
    expect(await anyoneCanRead(pageId), 'the page is readable through the space grant').toBe(true)

    let spaceEvents = 0
    const off = onDomainEvent((e) => { if (e.type === 'space.made_non_public') spaceEvents++ })
    await unsetSpacePublic(db, refusingDeletes(), app.searchDriver, { spaceId: openSpace, tenantId: TENANT, userId: OWNER, plan: 'business' })
      .catch(() => {})
    off()

    expect(await anyoneCanRead(pageId), 'still readable through the space').toBe(true)
    expect(spaceEvents, 'no event for a removal that did not happen').toBe(0)
    await expect(
      unsetSpacePublic(db, refusingDeletes(), app.searchDriver, { spaceId: openSpace, tenantId: TENANT, userId: OWNER, plan: 'business' }),
      'the call fails',
    ).rejects.toThrow()
    // take it out of public view before teardown
    await unsetSpacePublic(db, fgaClient, app.searchDriver, { spaceId: openSpace, tenantId: TENANT, userId: OWNER, plan: 'business' }).catch(() => {})
  }, 180_000)

  it('moving under a private parent fails if the grant cannot be removed', async () => {
    const parent = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `pgr-parent-${STAMP}` })).id
    pages.push(parent)
    await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: parent, tenantId: TENANT, userId: OWNER, plan: 'business' })
    const child = await freshPublicPage('moved')

    await expect(
      movePage(db, refusingDeletes(), app.searchDriver, { pageId: child, parentId: parent, afterId: null, userId: OWNER }),
      'the move fails',
    ).rejects.toThrow(/public grant/i)
    expect(await anyoneCanRead(child), 'still readable').toBe(true)
  }, 180_000)

  it('a successful removal emits the event', async () => {
    const pageId = await freshPublicPage('happy')
    const events = await eventsDuring(() =>
      unsetPagePublic(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, plan: 'business' }))

    expect(await anyoneCanRead(pageId), 'the grant really went').toBe(false)
    expect(events, 'event emitted').toEqual(['page.made_non_public'])
  }, 180_000)

  it('removing a grant that was never there still succeeds (convergence is not failure)', async () => {
    const { id } = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `pgr-never-${STAMP}` })
    pages.push(id)
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
    await expect(
      unsetPagePublic(db, fgaClient, app.searchDriver, { pageId: id, tenantId: TENANT, userId: OWNER, plan: 'business' }),
    ).resolves.toBeUndefined()
  }, 180_000)
})

// setPagePublic re-checks private after writing the grant (a concurrent setPagePrivate) and revokes
// it. A failure of that revoke must be reported.
const raceThenRefuseDeletes = () => {
  let privateReads = 0
  return Object.assign(Object.create(Object.getPrototypeOf(fgaClient) as object), fgaClient, {
    // not private when first asked (so the grant is written), private afterwards
    read: async (body: { object?: string; relation?: string }, ...rest: unknown[]) => {
      if (body?.relation === 'private') {
        privateReads += 1
        if (privateReads > 1) return { tuples: [{ key: { user: 'user:*', relation: 'private', object: body.object } }] }
        return { tuples: [] }
      }
      return (fgaClient.read as (b: unknown, ...r: unknown[]) => Promise<unknown>).call(fgaClient, body, ...rest)
    },
    write: async (body: { deletes?: unknown[] }, ...rest: unknown[]) => {
      if (body?.deletes?.length) throw new Error('the permission store is unavailable')
      return (fgaClient.write as (b: unknown, ...r: unknown[]) => Promise<unknown>).call(fgaClient, body, ...rest)
    },
  }) as typeof fgaClient
}

describe('the self-heal inside setPagePublic', () => {
  it('reports a grant it could not revoke', async () => {
    const { id: pageId } = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `pgr-race-${STAMP}` })
    pages.push(pageId)
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })

    let err: unknown
    await setPagePublic(db, raceThenRefuseDeletes(), app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, plan: 'business' })
      .catch((e: unknown) => { err = e })

    expect(err, 'the call fails').toBeTruthy()
    // not the 409, which means nothing was exposed
    expect((err as { statusCode?: number }).statusCode, `not a 409: ${String((err as Error).message)}`).not.toBe(409)
    expect(await anyoneCanRead(pageId), 'the grant is still there').toBe(true)
    // restore for teardown
    await unsetPagePublic(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, plan: 'business' }).catch(() => {})
  }, 180_000)
})
