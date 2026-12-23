import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { ensureMembers } from './helpers/membership.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, publishPage } from '../routes/pages.js'
import { createShareLink } from '../routes/share-links.js'
import { listFeed, markPatrolled } from '../routes/notifications.js'
import { listReviewQueue, reviewQueueCount } from '../routes/review-queue.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const OTHER_TENANT = 'tenant_rqueue'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
const OWNER = 'rqueue-owner', MOD = 'rqueue-mod', EDITOR = 'rqueue-editor'
const ANON = 'anon:0123456789ab'
let db!: TenantDb
let spaceA!: string, spaceB!: string, pageA!: string, privA!: string, pageB!: string
let linkId!: string, guestEvent!: string, privEvent!: string, bEvent!: string, memberEvent!: string, refusedEvent!: string, otherTenantEvent!: string
const pageIds: string[] = []
const tuples: { user: string; relation: string; object: string }[] = []

const insertEvent = async (args: { tenant?: string; type: string; page: string | null; space: string; actor: string }) =>
  (await admin<{ id: string }[]>`
    INSERT INTO feed_events (tenant_id, event_type, page_id, space_id, actor)
    VALUES (${args.tenant ?? TENANT}, ${args.type}, ${args.page}, ${args.space}, ${args.actor}) RETURNING id`)[0]!.id

beforeAll(async () => {
  await driver.ensureIndex(); await storage.ensureBucket()
  await ensureMembers(TENANT, [OWNER, MOD, EDITOR])
  db = await acquireTenantDb(asTenant(TENANT))
  spaceA = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'free', name: `rqueue-a-${Date.now().toString(36)}` })).id
  spaceB = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'free', name: `rqueue-b-${Date.now().toString(36)}` })).id
  // MOD moderates A only. EDITOR edits A (a plain member of it, no moderation).
  const g = [
    { user: `user:${MOD}`, relation: 'moderator', object: `space:${spaceA}` },
    { user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceA}` },
  ]
  await writeTuples(fgaClient, g); tuples.push(...g)
  pageA = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId: spaceA, userId: OWNER, title: 'RQ Open' })).id
  privA = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId: spaceA, userId: OWNER, title: 'RQ Private' })).id
  pageB = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId: spaceB, userId: OWNER, title: 'RQ Other Space' })).id
  pageIds.push(pageA, privA, pageB)
  for (const p of [pageA, privA, pageB]) {
    await admin`UPDATE pages SET ydoc = ${ydoc(`# first ${p}`)} WHERE id = ${p}`
    await publishPage(db, fgaClient, driver, storage, { pageId: p, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  }
  memberEvent = (await admin<{ id: string }[]>`SELECT id FROM feed_events WHERE page_id = ${pageA} ORDER BY created_at DESC LIMIT 1`)[0]!.id

  // A guest publishes pageA through a page edit link, so the event records the link and revision.
  linkId = (await createShareLink(db, fgaClient, { tenantId: TENANT, plan: 'free', userId: OWNER, resource: { type: 'page', id: pageA }, capability: 'edit', expiresInSeconds: null })).id
  await admin`UPDATE pages SET ydoc = ${ydoc('# guest rewrite')} WHERE id = ${pageA}`
  await publishPage(db, fgaClient, driver, storage, { pageId: pageA, subject: `share_link:${linkId}`, createdBy: ANON, context: { current_time: new Date().toISOString() } })
  guestEvent = (await admin<{ id: string }[]>`SELECT id FROM feed_events WHERE page_id = ${pageA} AND actor = ${ANON} LIMIT 1`)[0]!.id

  refusedEvent = await insertEvent({ type: 'abuse.publish_rejected_banned', page: pageA, space: spaceA, actor: ANON })
  privEvent = await insertEvent({ type: 'abuse.publish_rejected_mass_delete', page: privA, space: spaceA, actor: ANON })
  bEvent = await insertEvent({ type: 'page.published', page: pageB, space: spaceB, actor: ANON })

  // privA is private: MOD keeps moderate on the space but cannot view the page.
  const pv = [
    { user: 'user:*', relation: 'private', object: `page:${privA}` },
    { user: 'share_link:*', relation: 'private', object: `page:${privA}` },
  ]
  await writeTuples(fgaClient, pv); tuples.push(...pv)

  // Another tenant's event naming this tenant's space and page ids.
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${OTHER_TENANT}, 'rqueue', 'free') ON CONFLICT (id) DO NOTHING`
  otherTenantEvent = await insertEvent({ tenant: OTHER_TENANT, type: 'abuse.rate_capped_publish', page: pageA, space: spaceA, actor: ANON })
}, 90_000)

afterAll(async () => {
  await deleteTuples(fgaClient, tuples).catch(() => {})
  await admin`DELETE FROM feed_events WHERE tenant_id = ${OTHER_TENANT}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${OTHER_TENANT}`.catch(() => {})
  await admin`DELETE FROM share_links WHERE id = ${linkId ?? ''}`.catch(() => {})
  for (const id of pageIds) {
    await admin`DELETE FROM patrolled_events WHERE feed_event_id IN (SELECT id FROM feed_events WHERE page_id = ${id})`.catch(() => {})
    await admin`DELETE FROM feed_events WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM revisions WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  for (const s of [spaceA, spaceB]) await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: s, userId: OWNER }).catch(() => {})
  await db.release(); await admin.end(); await pool.end()
}, 60_000)

const queue = (sub: string, extra: Partial<Parameters<typeof listReviewQueue>[2]> = {}) =>
  listReviewQueue(db, fgaClient, { subject: `user:${sub}`, userId: sub, ...extra })

describe('review queue listing', () => {
  it('lists items for moderated spaces, not plain member edits', async () => {
    const items = (await queue(MOD))!
    const ids = items.map((i) => i.id)
    expect(ids).toContain(guestEvent)
    expect(ids).toContain(refusedEvent)
    expect(ids, 'a member publish is not queued').not.toContain(memberEvent)
  })

  it('hides other spaces and refuses naming one', async () => {
    const items = (await queue(MOD))!
    expect(items.map((i) => i.id)).not.toContain(bEvent)
    expect(await queue(MOD, { spaceId: spaceB })).toBeNull()
    // Naming A narrows to A.
    const onlyA = (await queue(MOD, { spaceId: spaceA }))!
    expect(onlyA.every((i) => i.spaceId === spaceA)).toBe(true)
    expect(onlyA.map((i) => i.id)).toContain(guestEvent)
  })

  it('a non-moderator gets an empty queue and a refused space', async () => {
    expect(await queue(EDITOR)).toEqual([])
    expect(await queue(EDITOR, { spaceId: spaceA })).toBeNull()
  })

  it('omits private pages the moderator cannot view', async () => {
    const items = (await queue(MOD, { status: 'all' }))!
    expect(items.map((i) => i.id)).not.toContain(privEvent)
    // The owner does see it.
    const owner = (await queue(OWNER, { status: 'all' }))!
    expect(owner.map((i) => i.id)).toContain(privEvent)
  })

  it('never lists another tenant\'s event', async () => {
    const items = (await queue(OWNER, { status: 'all' }))!
    expect(items.map((i) => i.id)).not.toContain(otherTenantEvent)
  })

  it('type filter maps refused, rate_limited and anonymous', async () => {
    const refused = (await queue(MOD, { type: 'refused' }))!
    expect(refused.map((i) => i.id)).toEqual([refusedEvent])
    const anonymous = (await queue(MOD, { type: 'anonymous' }))!
    expect(anonymous.map((i) => i.id)).toEqual([guestEvent])
    expect((await queue(MOD, { type: 'rate_limited' }))!).toEqual([])
  })

  it('status filter moves a reviewed item out of pending', async () => {
    await markPatrolled(db, fgaClient, { tenantId: TENANT, subject: `user:${MOD}`, memberSub: MOD, feedEventId: refusedEvent })
    try {
      expect((await queue(MOD))!.map((i) => i.id)).not.toContain(refusedEvent)
      const reviewed = (await queue(MOD, { status: 'reviewed' }))!
      expect(reviewed.map((i) => i.id)).toEqual([refusedEvent])
      expect(reviewed[0]!.reviewedAt).not.toBeNull()
    } finally {
      await admin`DELETE FROM patrolled_events WHERE feed_event_id = ${refusedEvent}`
    }
  })

  it('a guest publish carries its share link and revisions', async () => {
    const [row] = await admin<{ share_link_id: string | null; revision_id: string | null }[]>`
      SELECT share_link_id, revision_id FROM feed_events WHERE id = ${guestEvent}`
    expect(row!.share_link_id).toBe(linkId)
    expect(row!.revision_id).not.toBeNull()
    const item = (await queue(MOD))!.find((i) => i.id === guestEvent)!
    expect(item.reviewType).toBe('anonymous')
    expect(item.shareLink?.id).toBe(linkId)
    expect(item.revisionId).toBe(row!.revision_id)
    expect(item.previousRevisionId, 'the owner\'s publish is the revision before').not.toBeNull()
    // MOD has no `share` on the page, so may not revoke. The space manager may.
    expect(item.shareLink?.canRevoke).toBe(false)
    const asOwner = (await queue(OWNER))!.find((i) => i.id === guestEvent)!
    expect(asOwner.shareLink?.canRevoke).toBe(true)
  })

  it('a member publish records no share link', async () => {
    const [row] = await admin<{ share_link_id: string | null }[]>`SELECT share_link_id FROM feed_events WHERE id = ${memberEvent}`
    expect(row!.share_link_id).toBeNull()
  })
})

describe('review queue count', () => {
  it('counts pending items on viewable pages of moderated spaces', async () => {
    const mod = await reviewQueueCount(db, fgaClient, { subject: `user:${MOD}` })
    // guestEvent and refusedEvent in A only.
    const expected = (await queue(MOD))!.length
    expect(mod.count).toBe(expected)
    expect(mod.count).toBe(2)
    expect(mod.spaces.map((s) => s.id)).toEqual([spaceA])
  })

  it('a non-moderator counts zero and has no spaces', async () => {
    const ed = await reviewQueueCount(db, fgaClient, { subject: `user:${EDITOR}` })
    expect(ed).toEqual({ count: 0, spaces: [] })
  })

  it('reviewing an item lowers the count', async () => {
    await markPatrolled(db, fgaClient, { tenantId: TENANT, subject: `user:${MOD}`, memberSub: MOD, feedEventId: guestEvent })
    try {
      expect((await reviewQueueCount(db, fgaClient, { subject: `user:${MOD}` })).count).toBe(1)
    } finally {
      await admin`DELETE FROM patrolled_events WHERE feed_event_id = ${guestEvent}`
    }
  })
})

describe('/feed hides patrol state from non-moderators', () => {
  it('a moderator still gets `patrolled`', async () => {
    const items = await listFeed(db, fgaClient, { subject: `user:${MOD}`, spaceId: spaceA })
    const g = items.find((i) => i.id === guestEvent)
    expect(g).toBeDefined()
    expect(g!.patrolled).toBe(false)
  })

  it('a non-moderator gets the events without the field', async () => {
    const items = await listFeed(db, fgaClient, { subject: `user:${EDITOR}`, spaceId: spaceA })
    const g = items.find((i) => i.id === guestEvent)
    expect(g, 'the activity itself is still visible').toBeDefined()
    expect('patrolled' in g!).toBe(false)
    expect(items.every((i) => !('patrolled' in i))).toBe(true)
  })

  it('"Unreviewed only" returns nothing to a non-moderator', async () => {
    const items = await listFeed(db, fgaClient, { subject: `user:${EDITOR}`, spaceId: spaceA, unpatrolledOnly: true })
    expect(items).toEqual([])
  })
})
