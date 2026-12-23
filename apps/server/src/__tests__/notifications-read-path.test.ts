import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { mintGuestToken } from '@wikistead/auth'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, publishPage } from '../routes/pages.js'
import { createWatch, deleteWatch, isWatching, listNotifications, unreadCount, markNotificationRead, listFeed } from '../routes/notifications.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }

let db: TenantDb
let app: FastifyInstance
let spaceId: string
let pubPage: string // a normal page A + B can view
let privPage: string // private page: only A allowlisted, B is a space viewer but not allowlisted
const ACTOR = 'notif-actor', A = 'notif-a', B = 'notif-b'
const cleanupTuples: { user: string; relation: string; object: string }[] = []

async function setDraftAndPublish(pageId: string, body: string, actor: string) {
  await admin`UPDATE pages SET ydoc = ${draftYdoc(body)} WHERE id = ${pageId}`
  await publishPage(db, fgaClient, driver, storage, { pageId, subject: `user:${actor}`, createdBy: `user:${actor}` })
}
function draftYdoc(text: string): Buffer {
  const d = new Y.Doc(); d.getText('content').insert(0, text)
  return Buffer.from(Y.encodeStateAsUpdate(d))
}

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  // Space creation is granted to tenant members, so make these subjects members.
  await ensureMembers(TENANT, [ACTOR, A, B])
  app = await buildApp(); await app.ready()
  const space = await createSpace(db, fgaClient, { tenantId: TENANT, userId: ACTOR, plan: 'free', name: 'Notif Space' })
  spaceId = space.id
  // A + B are space viewers (so both can be space-watchers and view the public page).
  const grants = [
    { user: `user:${A}`, relation: 'viewer', object: `space:${spaceId}` },
    { user: `user:${B}`, relation: 'viewer', object: `space:${spaceId}` },
  ]
  await writeTuples(fgaClient, grants); cleanupTuples.push(...grants)

  const p1 = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: ACTOR, title: 'Public Doc' })
  pubPage = p1.id
  const p2 = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: ACTOR, title: 'Private Doc' })
  privPage = p2.id
  // Drafts have no page#space tuple until publish, so add it here.
  const spaceLinks = [pubPage, privPage].map((id) => ({ user: `space:${spaceId}`, relation: 'space', object: `page:${id}` }))
  await writeTuples(fgaClient, spaceLinks); cleanupTuples.push(...spaceLinks)
  // privPage is private with A on the allowlist, as setPagePrivate would write it.
  const privTuples = [
    { user: 'user:*', relation: 'private', object: `page:${privPage}` },
    { user: 'share_link:*', relation: 'private', object: `page:${privPage}` },
    { user: `user:${A}`, relation: 'view_direct', object: `page:${privPage}` }, // A is allowlisted
  ]
  await writeTuples(fgaClient, privTuples); cleanupTuples.push(...privTuples)
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanupTuples).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: ACTOR }).catch(() => {})
  await app.close()
  await db.release()
  await admin.end()
  await pool.end()
}, 60_000)

describe('watch write gate', () => {
  it('creating a watch on a missing or cross-tenant id is a 404', async () => {
    await expect(createWatch(db, fgaClient, { tenantId: TENANT, memberSub: A, resourceType: 'page', resourceId: 'no-such-page' }))
      .rejects.toMatchObject({ statusCode: 404 })
    await expect(createWatch(db, fgaClient, { tenantId: TENANT, memberSub: A, resourceType: 'space', resourceId: 'acme_space' }))
      .rejects.toMatchObject({ statusCode: 404 }) // cross-tenant space is hidden by RLS
  })
  it('a non-viewer of a private page cannot watch it (404)', async () => {
    await expect(createWatch(db, fgaClient, { tenantId: TENANT, memberSub: B, resourceType: 'page', resourceId: privPage }))
      .rejects.toMatchObject({ statusCode: 404 }) // B is not allowlisted
  })
})

describe('fan-out + notifications', () => {
  it('notifies a page watcher on publish but not the actor', async () => {
    await createWatch(db, fgaClient, { tenantId: TENANT, memberSub: A, resourceType: 'page', resourceId: pubPage })
    await createWatch(db, fgaClient, { tenantId: TENANT, memberSub: ACTOR, resourceType: 'page', resourceId: pubPage }) // the actor also watches
    await setDraftAndPublish(pubPage, 'hello', ACTOR)
    const aInbox = await listNotifications(db, fgaClient, { memberSub: A })
    expect(aInbox.some((n) => n.pageId === pubPage && n.eventType === 'page.published')).toBe(true)
    expect(aInbox[0]!.title).toBe('Public Doc') // title is resolved at read time
    const actorInbox = await listNotifications(db, fgaClient, { memberSub: ACTOR })
    expect(actorInbox.some((n) => n.pageId === pubPage)).toBe(false) // own actions reach the feed but raise no notification
  })

  it('a space watcher without page view never sees a private page event', async () => {
    // B and A watch the space. Only A is allowlisted on the private page.
    await createWatch(db, fgaClient, { tenantId: TENANT, memberSub: B, resourceType: 'space', resourceId: spaceId })
    await createWatch(db, fgaClient, { tenantId: TENANT, memberSub: A, resourceType: 'space', resourceId: spaceId })
    await setDraftAndPublish(privPage, 'secret', ACTOR)
    // B has the notification row from the space watch, but display is gated on page#view.
    const aInbox = await listNotifications(db, fgaClient, { memberSub: A })
    expect(aInbox.some((n) => n.pageId === privPage)).toBe(true)
    const bInbox = await listNotifications(db, fgaClient, { memberSub: B })
    expect(bInbox.some((n) => n.pageId === privPage)).toBe(false)
    expect(bInbox.some((n) => n.title === 'Private Doc')).toBe(false)
    // The unread count is raw, so B's row is still counted.
    expect(await unreadCount(db, { memberSub: B })).toBeGreaterThan(0)
  })

  it('revoking view hides a notification but keeps the row', async () => {
    // Give B a new public page to be notified about, then revoke it.
    const p = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: ACTOR, title: 'Revoke Doc' })
    const link = { user: `space:${spaceId}`, relation: 'space', object: `page:${p.id}` }
    await writeTuples(fgaClient, [link])
    await createWatch(db, fgaClient, { tenantId: TENANT, memberSub: B, resourceType: 'page', resourceId: p.id })
    await setDraftAndPublish(p.id, 'x', ACTOR)
    expect((await listNotifications(db, fgaClient, { memberSub: B })).some((n) => n.pageId === p.id)).toBe(true)
    // Revoke B with a restrict tuple.
    const deny = { user: `user:${B}`, relation: 'restricted', object: `page:${p.id}` }
    await writeTuples(fgaClient, [deny])
    expect((await listNotifications(db, fgaClient, { memberSub: B })).some((n) => n.pageId === p.id)).toBe(false)
    const [{ n }] = await db.sql<[{ n: number }]>`SELECT count(*)::int AS n FROM notifications WHERE member_sub = ${B}`
    expect(n).toBeGreaterThan(0) // the row is still there
    await deleteTuples(fgaClient, [deny, link]).catch(() => {})
  })
})

describe('member isolation + guest exclusion', () => {
  it('B cannot delete A\'s watch nor mark A\'s notification (false or 404)', async () => {
    const w = await createWatch(db, fgaClient, { tenantId: TENANT, memberSub: A, resourceType: 'page', resourceId: pubPage })
    expect(await deleteWatch(db, { id: w.id, memberSub: B })).toBe(false) // not B's row
    expect(await isWatching(db, { memberSub: A, resourceType: 'page', resourceId: pubPage })).toMatchObject({ watching: true })
    const [aNotif] = await db.sql<{ id: string }[]>`SELECT id FROM notifications WHERE member_sub = ${A} LIMIT 1`
    if (aNotif) expect(await markNotificationRead(db, { id: aNotif.id, memberSub: B })).toBe(false)
  })

  it('a share-link guest gets 401 on /watches, /feed and /notifications', async () => {
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: 'notif-link', resource: { type: 'page', id: pubPage }, capability: 'view' })
    const H = { host: 'dev.localhost', authorization: `Bearer ${tok}` }
    for (const url of ['/watches', '/feed', '/notifications', '/notifications/unread-count']) {
      const res = await app.inject({ method: 'GET', url, headers: H })
      expect(res.statusCode, `${url} must reject a guest`).toBe(401)
    }
    const post = await app.inject({ method: 'POST', url: '/watches', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ resourceType: 'page', resourceId: pubPage }) })
    expect(post.statusCode).toBe(401)
  })

  it('a member (dev-token) can list their own empty feed/inbox over HTTP (200)', async () => {
    const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
    expect((await app.inject({ method: 'GET', url: '/feed', headers: H })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/notifications/unread-count', headers: H })).statusCode).toBe(200)
  })
})

describe('feed cross-space view filter', () => {
  it('the feed drops events on pages the caller cannot view (double gate), keeps viewable ones', async () => {
    const aFeed = await listFeed(db, fgaClient, { subject: `user:${A}` })
    // A can view both pages, and the feed is newest first.
    expect(aFeed.some((e) => e.pageId === pubPage)).toBe(true)
    const bFeed = await listFeed(db, fgaClient, { subject: `user:${B}` })
    // B cannot view privPage, so its events are absent.
    expect(bFeed.some((e) => e.pageId === privPage)).toBe(false)
    expect(bFeed.some((e) => e.title === 'Private Doc')).toBe(false)
  })
})
