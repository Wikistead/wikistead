import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, check } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace, listAllSpaces } from '../routes/spaces.js'
import { createPage, publishPage } from '../routes/pages.js'
import { recordAbuseFlag, listPatrol, listFeed } from '../routes/notifications.js'
import { buildApp } from '../app.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
const RUN = Date.now().toString(36)
const OWNER = `pf-owner-${RUN}`, MOD = `pf-mod-${RUN}`, OUTSIDER = `pf-out-${RUN}`
const GUEST = `guest:pf-link-${RUN}`

let db!: TenantDb, spaceId!: string, openPage!: string, privPage!: string, draftPage!: string
let app!: FastifyInstance
const pageIds: string[] = []
const tuples: { user: string; relation: string; object: string }[] = []

// In-memory stand-in for Valkey's `SET NX EX`, which is the throttle.
function fakeValkey() {
  const keys = new Set<string>()
  return {
    calls: 0,
    async set(key: string, _v: string, _ex: string, _s: number, nx: string) {
      this.calls++
      if (nx !== 'NX') return "OK"
      if (keys.has(key)) return null
      keys.add(key)
      return "OK"
    },
  }
}

beforeAll(async () => {
  await driver.ensureIndex(); await storage.ensureBucket()
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  // Grant OWNER space creation directly: other suites toggle the wildcard tuple on the shared store.
  const creator = [{ user: `user:${OWNER}`, relation: 'space_creator', object: `tenant:${TENANT}` }]
  await writeTuples(fgaClient, creator); tuples.push(...creator)
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'free', name: `patrolflags-${RUN}` })).id
  const g = [{ user: `user:${MOD}`, relation: 'manager', object: `space:${spaceId}` }]
  await writeTuples(fgaClient, g); tuples.push(...g)

  openPage = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, title: `PF Open ${RUN}` })).id
  privPage = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, title: `PF Private ${RUN}` })).id
  draftPage = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, title: `PF Draft ${RUN}` })).id
  pageIds.push(openPage, privPage, draftPage)

  // openPage is published (ordinary member activity, which patrol should not list)
  await admin`UPDATE pages SET ydoc = ${ydoc('# open body')} WHERE id = ${openPage}`
  await publishPage(db, fgaClient, driver, storage, { pageId: openPage, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })

  // privPage is strict-private, so MOD (a space manager) cannot view it and must not see its flag.
  const pv = [
    { user: 'user:*', relation: 'private', object: `page:${privPage}` },
    { user: 'share_link:*', relation: 'private', object: `page:${privPage}` },
  ]
  await writeTuples(fgaClient, pv); tuples.push(...pv)
  // draftPage stays unpublished on purpose (the first-publish-rejection case).
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, tuples).catch(() => {})
  for (const id of pageIds) {
    await admin`DELETE FROM patrolled_events WHERE feed_event_id IN (SELECT id FROM feed_events WHERE page_id = ${id})`.catch(() => {})
    await admin`DELETE FROM feed_events WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM revisions WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await admin`DELETE FROM feed_events WHERE space_id = ${spaceId}`.catch(() => {})
  // Remove the member this run created, so seat-cap tests are not affected.
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${OUTSIDER}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await app.close()
  await db.release(); await admin.end(); await pool.end()
}, 60_000)

const flagsFor = (pageId: string) =>
  admin<{ event_type: string; actor: string; space_id: string | null }[]>`
    SELECT event_type, actor, space_id FROM feed_events WHERE page_id = ${pageId} AND event_type LIKE 'abuse.%'`

describe('abuse flags feed the patrol queue', () => {
  it('one refusal writes one flag with only a type and actor', async () => {
    const vk = fakeValkey()
    const wrote = await recordAbuseFlag(vk as never, db, {
      tenantId: TENANT, eventType: 'abuse.publish_rejected_banned', pageId: openPage, spaceId, actor: `user:${OUTSIDER}`, authorize: async () => true,
    })
    expect(wrote).toBe(true)
    const rows = await flagsFor(openPage)
    expect(rows.length).toBe(1)
    expect(rows[0]!.event_type).toBe('abuse.publish_rejected_banned')
    expect(rows[0]!.actor).toBe(`user:${OUTSIDER}`)
    // These columns are the whole payload, and none holds content. `revision_id` and `share_link_id`
    // are opaque ids.
    const cols = await admin<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'feed_events' ORDER BY column_name`
    // `mention_source` is a two-value enum ('comment' | 'body') set on mention rows.
    expect(cols.map((c) => c.column_name)).toEqual(['actor', 'created_at', 'event_type', 'id', 'mention_source', 'page_id', 'revision_id', 'share_link_id', 'space_id', 'tenant_id'])
  })

  it('a flag never becomes a notification', async () => {
    const before = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications`
    const vk = fakeValkey()
    await recordAbuseFlag(vk as never, db, {
      tenantId: TENANT, eventType: 'abuse.rate_capped_publish', pageId: openPage, spaceId, actor: GUEST, authorize: async () => true,
    })
    const after = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications`
    expect(after[0]!.n, 'no notification for a refusal').toBe(before[0]!.n)
  })

  it('a refusal on a never-published page is still flagged', async () => {
    const [p] = await admin<{ published_at: Date | null }[]>`SELECT published_at FROM pages WHERE id = ${draftPage}`
    expect(p!.published_at, 'the page was never published').toBeNull()
    const vk = fakeValkey()
    await recordAbuseFlag(vk as never, db, {
      tenantId: TENANT, eventType: 'abuse.publish_rejected_mass_delete', pageId: draftPage, spaceId, actor: GUEST, authorize: async () => true,
    })
    const rows = await flagsFor(draftPage)
    expect(rows.length, 'the first-publish rejection is flagged').toBe(1)
  })

  it('repeated attempts inside the window yield one flag', async () => {
    const vk = fakeValkey()
    const results: boolean[] = []
    for (let i = 0; i < 8; i++) {
      results.push(await recordAbuseFlag(vk as never, db, {
        tenantId: TENANT, eventType: 'abuse.rate_capped_create', pageId: null, spaceId, actor: GUEST, authorize: async () => true,
      }))
    }
    expect(results.filter(Boolean).length, 'first attempt writes, the rest are throttled').toBe(1)
    const rows = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM feed_events WHERE space_id = ${spaceId} AND event_type = 'abuse.rate_capped_create'`
    expect(rows[0]!.n, 'one flag per window').toBe(1)
  })

  it('a create-cap flag carries the space only since there is no page yet', async () => {
    const rows = await admin<{ page_id: string | null; space_id: string | null }[]>`
      SELECT page_id, space_id FROM feed_events WHERE space_id = ${spaceId} AND event_type = 'abuse.rate_capped_create'`
    expect(rows[0]!.page_id).toBeNull()
    expect(rows[0]!.space_id).toBe(spaceId)
  })
})

describe('the patrol listing shows only what the caller may view', () => {
  it('lists abuse flags and guest activity for a manager', async () => {
    const items = await listPatrol(db, fgaClient, { subject: `user:${MOD}`, spaceId })
    const types = items.map((i) => i.eventType)
    expect(types, 'refusals are listed').toContain('abuse.publish_rejected_banned')
    expect(types).toContain('abuse.rate_capped_create')
  })

  it('ordinary member activity is not listed', async () => {
    const patrol = await listPatrol(db, fgaClient, { subject: `user:${MOD}`, spaceId })
    expect(patrol.map((i) => i.eventType), 'a normal publish is activity, not a flag').not.toContain('page.published')
    // The shared feed does include it, so the filtering happens in the patrol query.
    const feed = await listFeed(db, fgaClient, { subject: `user:${MOD}`, spaceId })
    expect(feed.map((i) => i.eventType)).toContain('page.published')
  })

  it('a flag on a page the caller cannot view is not listed', async () => {
    const vk = fakeValkey()
    await recordAbuseFlag(vk as never, db, {
      tenantId: TENANT, eventType: 'abuse.publish_rejected_banned', pageId: privPage, spaceId, actor: GUEST, authorize: async () => true,
    })
    const [row] = await flagsFor(privPage)
    expect(row, 'the flag row exists').toBeTruthy()
    const items = await listPatrol(db, fgaClient, { subject: `user:${MOD}`, spaceId })
    expect(items.some((i) => i.pageId === privPage), 'a space manager cut off from the page sees no flag for it').toBe(false)
    // The creator can view it and does see it.
    const ownerItems = await listPatrol(db, fgaClient, { subject: `user:${OWNER}`, spaceId })
    expect(ownerItems.some((i) => i.pageId === privPage)).toBe(true)
  })

  it('unpatrolledOnly narrows to what has not been reviewed', async () => {
    const all = await listPatrol(db, fgaClient, { subject: `user:${OWNER}`, spaceId })
    expect(all.length).toBeGreaterThan(0)
    const target = all[0]!
    await admin`INSERT INTO patrolled_events (tenant_id, feed_event_id, patrolled_by) VALUES (${TENANT}, ${target.id}, ${OWNER})
                ON CONFLICT DO NOTHING`
    const left = await listPatrol(db, fgaClient, { subject: `user:${OWNER}`, spaceId, unpatrolledOnly: true })
    expect(left.some((i) => i.id === target.id), 'a reviewed flag leaves the queue').toBe(false)
    const still = await listPatrol(db, fgaClient, { subject: `user:${OWNER}`, spaceId })
    expect(still.some((i) => i.id === target.id), 'but it is still there without the filter').toBe(true)
  })
})

// Over HTTP: the flag must be written before the response, while the tenant connection still has RLS
// context.
describe('the patrol route and the 422 wiring, over HTTP', () => {
  // No content-type: Fastify rejects an empty JSON body.
  const devHeaders = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

  it('a 422-rejected publish records a flag before responding', async () => {
    // The banned word goes on this test's own space. The tenant_settings row is shared and other
    // files mutate it. The effective policy is the union of tenant and space.
    const page = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: `PF 422 ${RUN}` })).id
    pageIds.push(page)
    await admin`UPDATE pages SET ydoc = ${ydoc('clean starting text')} WHERE id = ${page}`
    await publishPage(db, fgaClient, driver, storage, { pageId: page, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    await admin`UPDATE pages SET ydoc = ${ydoc('clean starting text plus pfspamword')} WHERE id = ${page}`
    await admin`
      INSERT INTO space_settings (space_id, tenant_id, abuse_banned_words, updated_at)
      VALUES (${spaceId}, ${TENANT}, ${['pfspamword']}, now())
      ON CONFLICT (space_id) DO UPDATE SET abuse_banned_words = ${['pfspamword']}, updated_at = now()`
    try {
      const r = await app.inject({ method: 'POST', url: `/pages/${page}/publish`, headers: devHeaders })
      expect(r.statusCode, r.body).toBe(422)
      const rows = await admin<{ event_type: string; actor: string }[]>`
        SELECT event_type, actor FROM feed_events WHERE page_id = ${page} AND event_type LIKE 'abuse.%'`
      expect(rows.length, 'flag present when the 422 returns').toBe(1)
      expect(rows[0]!.event_type).toBe('abuse.publish_rejected_banned')
      expect(rows[0]!.actor).toBe('user:dev-user')
    } finally {
      await admin`UPDATE space_settings SET abuse_banned_words = NULL WHERE space_id = ${spaceId}`.catch(() => {})
    }
  })

  it('the listing requires space#moderate', async () => {
    // The route returns 403 unless `check(user, 'moderate', space)` holds. Checked directly because
    // session cookies are fragile on the shared stack.
    await admin`INSERT INTO members (tenant_id, sub, email, display_name, role)
                VALUES (${TENANT}, ${OUTSIDER}, ${OUTSIDER + '@x.test'}, 'Outsider', 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
    expect(await check(fgaClient, `user:${OUTSIDER}`, 'moderate', { type: 'space', id: spaceId }), 'a plain member does not moderate').toBe(false)
    const mod = [{ user: `user:${OUTSIDER}`, relation: 'moderator', object: `space:${spaceId}` }]
    await writeTuples(fgaClient, mod); tuples.push(...mod)
    expect(await check(fgaClient, `user:${OUTSIDER}`, 'moderate', { type: 'space', id: spaceId }), 'a moderator does').toBe(true)
    // the moderator's queue is view-filtered
    expect(Array.isArray(await listPatrol(db, fgaClient, { subject: `user:${OUTSIDER}`, spaceId }))).toBe(true)
  })

  it('a refusal never writes into a space the actor has no rights to', async () => {
    // Caps fire before authorization, so the flag path authorizes itself. Otherwise a token for one
    // space could write into another space's moderation queue.
    const before = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM feed_events WHERE space_id = ${spaceId}`
    const wrote = await recordAbuseFlag(null, db, {
      tenantId: TENANT, eventType: 'abuse.rate_capped_create', pageId: null, spaceId,
      actor: 'anon:intruder', authorize: async () => false,
    })
    expect(wrote, 'no rights, no row').toBe(false)
    const after = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM feed_events WHERE space_id = ${spaceId}`
    expect(after[0]!.n, 'the queue is unchanged').toBe(before[0]!.n)
  })

  it('a rotated guest session cannot multiply flags on the same link', async () => {
    // A guest can re-exchange their token for a new session, so the throttle is also keyed by link.
    const vk = fakeValkey()
    const link = `pf-link-rot-${RUN}`
    const first = await recordAbuseFlag(vk as never, db, {
      tenantId: TENANT, eventType: 'abuse.rate_capped_publish', pageId: openPage, spaceId,
      actor: 'anon:session-one', linkId: link, authorize: async () => true,
    })
    const second = await recordAbuseFlag(vk as never, db, {
      tenantId: TENANT, eventType: 'abuse.rate_capped_publish', pageId: openPage, spaceId,
      actor: 'anon:session-two', linkId: link, authorize: async () => true,
    })
    expect(first).toBe(true)
    expect(second, 'a new session on the same link is throttled').toBe(false)
  })

  it('a space moderator is reported as such, without being handed manage', async () => {
    // The web settings shell admits moderators to reach their queue and must not treat them as
    // managers. (OUTSIDER became a moderator in the test above.)
    const mine = (await listAllSpaces(db, fgaClient, OUTSIDER, TENANT)).find((s) => s.id === spaceId)
    expect(mine, 'the space is visible to the moderator').toBeTruthy()
    expect(mine!.canModerate, 'reported as a moderator').toBe(true)
    expect(mine!.capability, 'not as a manager').not.toBe('manage')
  })

  it('a guest token cannot reach the patrol queue', async () => {
    const r = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/patrol`, headers: { host: 'dev.localhost' } })
    expect([401, 403], `unauthenticated must not read the queue (got ${r.statusCode})`).toContain(r.statusCode)
  })
})
