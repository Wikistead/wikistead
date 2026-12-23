// Repeats are prevented by a diff against the previous published text and a 24 h cool-down ledger, so
// the diff tests age the ledger first (`ageNotices`).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { zipSync, strToU8 } from 'fflate'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, fgaModelId, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { createSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, publishPage, setPagePrivate } from '../routes/pages.js'
import { restoreRevision } from '../routes/revisions.js'
import { listNotifications } from '../routes/notifications.js'
import { drainMentionScanOutbox, processMentionScanRow, bodyMentionBucketKey, BODY_MENTION_PUBLISH_CAP, type MentionScanRow } from '../mention-scan.js'
import { drainEmailOutbox } from '../email/outbox.js'
import { registerEmailDriver, registerEmailDriverResolver, type EmailMessage } from '@wikistead/hooks'
import { ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const asTenant = (t: PrivateTenant): Tenant => ({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }

let app: FastifyInstance
let T: PrivateTenant // the tenant under test
let T2: PrivateTenant // another tenant, for the forged cross-tenant id
let db: TenantDb
let spaceId = ''
// Members of T who can view everything in the space.
const VIEWERS = ['b', 'c', 'd', 'e', 'f', 'k'].map((n) => `bm-${n}-${STAMP}`)
const [B, C, D, E, F, K] = VIEWERS as [string, string, string, string, string, string]
const X = `bm-x-${STAMP}` // a member of T with no access to the space
const Z = `bm-z-${STAMP}` // a member of T2
const ids = new Map<string, string>() // sub → members.id

const link = (sub: string, name = sub) => `[@${name}](/members/${ids.get(sub)!})`
const doc = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))
const setDraft = (pageId: string, text: string) => admin`UPDATE pages SET ydoc = ${doc(text)}, has_unpublished_changes = true WHERE id = ${pageId}`
const newPage = async (title = `bm-${Math.random().toString(36).slice(2, 8)}`) =>
  (await createPage(db, fgaClient, app.searchDriver, { tenantId: T.id, spaceId, userId: OWNER, title })).id
const publish = async (pageId: string, body: string) => {
  await setDraft(pageId, body)
  return publishPage(db, fgaClient, app.searchDriver, app.storageDriver, {
    pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}`, mentions: { valkey: app.valkey },
  })
}
/** Count of `mention` notifications for this page and member. */
const bells = async (sub: string, pageId: string, tenantId = T.id) => (await admin<{ n: number }[]>`
  SELECT count(*)::int AS n FROM notifications n JOIN feed_events e ON e.id = n.event_id
  WHERE n.tenant_id = ${tenantId} AND n.member_sub = ${sub} AND e.event_type = 'mention' AND e.page_id = ${pageId}`)[0]!.n
const mails = async (sub: string, tenantId = T.id) => (await admin<{ n: number }[]>`
  SELECT count(*)::int AS n FROM email_outbox WHERE tenant_id = ${tenantId} AND member_sub = ${sub} AND class = 'mention'`)[0]!.n
const mentionEvents = async (pageId: string) => (await admin<{ n: number }[]>`
  SELECT count(*)::int AS n FROM feed_events WHERE page_id = ${pageId} AND event_type = 'mention'`)[0]!.n
const pending = async (pageId: string) => admin<{ id: string; attempts: number; member_ids: string[] }[]>`
  SELECT id, attempts, member_ids FROM mention_scan_outbox WHERE page_id = ${pageId}`
/** Age every ledger claim past the cool-down so only the diff decides. */
const ageNotices = (pageId: string) => admin`UPDATE mention_notices SET notified_at = now() - interval '25 hours' WHERE page_id = ${pageId}`
const enqueueRaw = async (pageId: string, subs: string[]) => (await admin<{ id: string }[]>`
  INSERT INTO mention_scan_outbox (tenant_id, page_id, revision_id, actor_sub, member_ids)
  VALUES (${T.id}, ${pageId}, 'rev-test', ${OWNER}, ${subs.map((s) => ids.get(s)!)}) RETURNING id`)[0]!.id

beforeAll(async () => {
  T = await privateTenant(admin, 'tbodymention')
  T2 = await privateTenant(admin, 'tbodymentionb')
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
  spaceId = (await createSpace(db, fgaClient, { tenantId: T.id, userId: OWNER, plan: 'business', name: `bm-${STAMP}` })).id
  for (const sub of [...VIEWERS, X]) {
    const [r] = await admin<{ id: string }[]>`
      INSERT INTO members (tenant_id, sub, display_name, email) VALUES (${T.id}, ${sub}, ${sub}, ${`${sub}@t.test`}) RETURNING id`
    ids.set(sub, r!.id)
  }
  await ensureMembers(T.id, [...VIEWERS, X])
  for (const sub of VIEWERS) {
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T.id, userId: OWNER, grantee: `user:${sub}`, capability: 'view', plan: 'business' })
  }
  const [z] = await admin<{ id: string }[]>`
    INSERT INTO members (tenant_id, sub, display_name, email) VALUES (${T2.id}, ${Z}, ${Z}, ${`${Z}@t.test`}) RETURNING id`
  ids.set(Z, z!.id)
  await ensureMembers(T2.id, [Z])
}, 240_000)

afterAll(async () => {
  await admin`DELETE FROM mention_scan_outbox WHERE tenant_id IN (${T.id}, ${T2.id})`.catch(() => {})
  await db?.release()
  await app?.close()
  await T?.dispose().catch(() => {})
  await T2?.dispose().catch(() => {})
  await admin.end()
  await pool.end()
}, 240_000)

beforeEach(async () => {
  await app.valkey.del(bodyMentionBucketKey(T.id, OWNER))
  await app.valkey.del(bodyMentionBucketKey(T2.id, OWNER))
})

describe('the diff holds only people newly added since the previous published revision', () => {
  it('notifies a space member on the first publish', async () => {
    const p = await newPage()
    // A never-published page is creator-only, so the view check must run after page#space is written.
    expect(await fgaClient.check({ user: `user:${B}`, relation: 'view', object: `page:${p}` }).then((r) => r.allowed), 'precondition: the draft is creator-only').toBe(false)
    const r = await publish(p, `Hi ${link(B)} and ${link(C)}.`)
    expect(r.mentionsNotNotified).toBe(0)
    expect(await bells(B, p)).toBe(1)
    expect(await bells(C, p)).toBe(1)
    expect(await pending(p), 'nothing left for the worker').toEqual([])
  }, 120_000)

  it('never notifies from a draft', async () => {
    const p = await newPage()
    await setDraft(p, `Draft ${link(B)}`)
    await setDraft(p, `Draft ${link(B)} ${link(C)}`)
    expect(await pending(p)).toEqual([])
    expect(await bells(B, p) + await bells(C, p)).toBe(0)
  }, 60_000)

  it('diffs against the previous published text, not the draft', async () => {
    const p = await newPage()
    await publish(p, `v1 ${link(B)}`)
    expect(await bells(B, p)).toBe(1)
    // The draft drops B and adds C, and is never published.
    await setDraft(p, `draft ${link(C)}`)
    await ageNotices(p)
    // The next publish keeps B and adds D; only D is new relative to v1.
    await publish(p, `v2 ${link(B)} ${link(D)}`)
    expect(await bells(B, p), 'B was already in the published v1').toBe(1)
    expect(await bells(C, p), 'C only ever lived in an unpublished draft').toBe(0)
    expect(await bells(D, p), 'D is new').toBe(1)
  }, 120_000)

  it('notifies only the added person when re-publishing', async () => {
    const p = await newPage()
    await publish(p, `${link(B)}`)
    await ageNotices(p)
    await publish(p, `${link(B)} (edited)`)
    expect(await bells(B, p)).toBe(1)
    await ageNotices(p)
    await publish(p, `${link(B)} (edited) ${link(C)}`)
    expect(await bells(B, p)).toBe(1)
    expect(await bells(C, p)).toBe(1)
  }, 120_000)

  it('counts a person mentioned many times in one publish once', async () => {
    const p = await newPage()
    const before = await mails(E)
    // more repeats than the per-publish cap
    const r = await publish(p, Array.from({ length: BODY_MENTION_PUBLISH_CAP + 10 }, (_, i) => link(E, `E ${i}`)).join(' '))
    expect(await bells(E, p)).toBe(1)
    expect(await mails(E) - before).toBe(1)
    expect(r.mentionsNotNotified, 'one person is one person, however often named').toBe(0)
    expect(await app.valkey.get(bodyMentionBucketKey(T.id, OWNER)), 'the hourly bucket spent one unit').toBe('1')
  }, 120_000)

  it('ignores code, :::table HTML and link text but counts callout bodies', async () => {
    const p = await newPage()
    const body = [
      'Inline: `' + link(B) + '`',
      '',
      '```md',
      link(C),
      '```',
      '',
      `Only the text says it: [@${D}](https://example.com/members/x) and [see /members/${ids.get(D)}](/p/00000000-0000-0000-0000-000000000000)`,
      '',
      ':::table',
      `<table><tr><td><a href="/members/${ids.get(E)}">@${E}</a></td></tr></table>`,
      ':::',
      '',
      ':::callout{type=info}',
      `Inside a callout: ${link(F)}`,
      ':::',
    ].join('\n')
    await publish(p, body)
    for (const sub of [B, C, D, E]) expect(await bells(sub, p), `${sub} is not mentioned`).toBe(0)
    expect(await bells(F, p), 'a callout body is Markdown, so F is mentioned').toBe(1)
  }, 120_000)
})

describe('re-mention cool-down', () => {
  it('notifies a re-added person again only after 24 h', async () => {
    const p = await newPage()
    await publish(p, `${link(K)}`)
    expect(await bells(K, p)).toBe(1)
    await publish(p, `gone`)
    await publish(p, `back ${link(K)}`)
    expect(await bells(K, p), 'removed and re-added inside the cool-down: no second notification').toBe(1)
    await publish(p, `gone again`)
    await ageNotices(p) // the cool-down has passed
    await publish(p, `back again ${link(K)}`)
    expect(await bells(K, p), 'past the cool-down a re-added mention is new').toBe(2)
  }, 120_000)
})

describe('revision restore, import and guest publish never notify', () => {
  it('does not notify on restore, which becomes the next baseline', async () => {
    const p = await newPage()
    const v1 = await publish(p, `v1 ${link(D)}`)
    expect(await bells(D, p)).toBe(1)
    await publish(p, `v2 without anyone`)
    await ageNotices(p)
    await restoreRevision(db, fgaClient, app.valkey, app.storageDriver, { tenantId: T.id, pageId: p, revId: v1.revisionId!, userId: OWNER, plan: 'business' })
    expect(await pending(p), 'a restore enqueues nothing').toEqual([])
    expect(await bells(D, p), 'restoring a revision that mentions D does not notify D').toBe(1)
    await ageNotices(p)
    // The restored text (with D) is now the published baseline: adding C notifies C only.
    await publish(p, `v1 ${link(D)} plus ${link(C)}`)
    expect(await bells(D, p), 'D is in the restored baseline').toBe(1)
    expect(await bells(C, p)).toBe(1)
  }, 120_000)

  it('does not notify from an import', async () => {
    const zip = zipSync({ 'Named.md': strToU8(`# Named\n\nPing ${link(B)} and ${link(C)}.\n`) })
    const res = await app.inject({
      method: 'POST', url: `/spaces/${spaceId}/import`, headers: T.H,
      payload: JSON.stringify({ zipBase64: Buffer.from(zip).toString('base64') }),
    })
    expect(res.statusCode, res.body).toBeLessThan(300)
    const [pg] = await admin<{ id: string; published_md: string | null }[]>`
      SELECT id, published_md FROM pages WHERE tenant_id = ${T.id} AND space_id = ${spaceId} AND title = 'Named'`
    expect(pg?.published_md ?? '', 'precondition: the import published the body with the links').toContain(`/members/${ids.get(B)}`)
    expect(await pending(pg!.id)).toEqual([])
    expect(await mentionEvents(pg!.id)).toBe(0)
  }, 120_000)

  it('does not notify from a guest publish and gives guests no directory', async () => {
    const p = await newPage()
    await publish(p, 'start')
    const lr = await app.inject({ method: 'POST', url: '/share-links', headers: T.H, payload: { resource: { type: 'page', id: p }, capability: 'edit', expiresInSeconds: null } })
    expect(lr.statusCode, lr.body).toBeLessThan(300)
    const linkId = (lr.json() as { id: string }).id
    const tok = await mintGuestToken(guestCfg, { tenantId: T.id, shareLinkId: linkId, resource: { type: 'page', id: p }, capability: 'edit', anonId: 'anon:00000000a182' })
    const guest = { host: T.H.host, authorization: `Bearer ${tok}` }
    await setDraft(p, `guest wrote ${link(B)}`)
    const res = await app.inject({ method: 'POST', url: `/pages/${p}/publish`, headers: guest })
    expect(res.statusCode, res.body).toBe(200)
    expect((await admin<{ published_md: string }[]>`SELECT published_md FROM pages WHERE id = ${p}`)[0]!.published_md).toContain('guest wrote')
    expect(await pending(p)).toEqual([])
    expect(await bells(B, p)).toBe(0)
    const dir = await app.inject({ method: 'GET', url: `/pages/${p}/mentionable`, headers: guest })
    expect(dir.statusCode, 'the member directory refuses a guest token').toBeGreaterThanOrEqual(400)
    expect(dir.body).not.toContain(B)
  }, 120_000)
})

describe('only members who can view the page are notified', () => {
  it('sends nothing to a member who cannot view the page', async () => {
    const p = await newPage(`Secret title ${STAMP}`)
    await publish(p, `for ${link(X)}`)
    expect(await bells(X, p)).toBe(0)
    expect(await mails(X)).toBe(0)
    expect(await mentionEvents(p), 'no mention event was written at all').toBe(0)
    const inbox = await listNotifications(db, fgaClient, { memberSub: X })
    expect(JSON.stringify(inbox)).not.toContain(p)
    expect(JSON.stringify(inbox)).not.toContain(`Secret title ${STAMP}`)
  }, 120_000)

  it('ignores a link to another tenant\'s member id', async () => {
    const p = await newPage()
    await publish(p, `forged ${link(Z)}`)
    expect(await pending(p)).toEqual([])
    expect(await bells(Z, p, T.id) + await bells(Z, p, T2.id)).toBe(0)
    expect(await mails(Z, T2.id) + await mails(Z, T.id)).toBe(0)
    const forged = await app.inject({ method: 'GET', url: `/members/card/${ids.get(Z)}`, headers: T.AUTH })
    const random = await app.inject({ method: 'GET', url: '/members/card/6f0c2d1e-8b7a-4c3e-9f41-2a5d0e7c9b13', headers: T.AUTH })
    expect(forged.statusCode).toBe(404)
    expect(random.statusCode).toBe(404)
    expect(forged.body).toBe(random.body)
    const own = await app.inject({ method: 'GET', url: `/members/card/${ids.get(B)}`, headers: T.AUTH })
    expect(own.statusCode).toBe(200)
    expect(own.json()).toEqual({ id: ids.get(B), sub: B, displayName: B, hasAvatar: false })
  }, 120_000)

  it('checks FGA with the configured authorization model id', async () => {
    const p = await newPage()
    const spy = vi.spyOn(fgaClient, 'batchCheck')
    try {
      await publish(p, `${link(C)}`)
      const calls = spy.mock.calls.filter((c) => JSON.stringify(c[0]).includes(`page:${p}`))
      expect(calls.length).toBeGreaterThan(0)
      for (const c of calls) expect((c[1] as { authorizationModelId?: string } | undefined)?.authorizationModelId).toBe(fgaModelId())
    } finally { spy.mockRestore() }
    expect(await bells(C, p)).toBe(1)
  }, 120_000)

  it('drops the row when the page becomes private before the drain', async () => {
    const p = await newPage()
    await publish(p, 'published')
    await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: p, tenantId: T.id, userId: OWNER })
    await enqueueRaw(p, [B])
    await drainMentionScanOutbox(fgaClient, { batch: 50 })
    expect(await pending(p)).toEqual([])
    expect(await bells(B, p)).toBe(0)
  }, 120_000)

  it('hides the notification and suppresses the mail after access is revoked', async () => {
    const p = await newPage(`Later private ${STAMP}`)
    await publish(p, `${link(D)}`)
    expect(await bells(D, p)).toBe(1)
    const before = await listNotifications(db, fgaClient, { memberSub: D })
    const mine = before.find((i) => i.pageId === p)
    expect(mine?.mentionSource, 'the bell knows this came from the page body').toBe('body')
    await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: p, tenantId: T.id, userId: OWNER })
    const after = await listNotifications(db, fgaClient, { memberSub: D })
    expect(after.some((i) => i.pageId === p), 'the display gate hides it').toBe(false)
    const sent: EmailMessage[] = []
    registerEmailDriverResolver(() => null)
    // @ts-expect-error deliberate reset of the boot-time slot
    registerEmailDriver(null)
    await admin`UPDATE email_outbox SET next_attempt_at = now() - interval '1 second' WHERE tenant_id = ${T.id} AND member_sub = ${D}`
    await drainEmailOutbox({ fallback: { send: async (m: EmailMessage) => { sent.push(m) } }, log: () => {}, batch: 50 })
    expect(sent.filter((m) => m.subject.includes(`Later private ${STAMP}`)), 'the send-time gate suppresses the mail').toEqual([])
  }, 120_000)

  it('removes the notification from the inbox when view access is revoked', async () => {
    const s2 = (await createSpace(db, fgaClient, { tenantId: T.id, userId: OWNER, plan: 'business', name: `bm2-${STAMP}` })).id
    const p = (await createPage(db, fgaClient, app.searchDriver, { tenantId: T.id, spaceId: s2, userId: OWNER, title: 'revoke' })).id
    await writeTuples(fgaClient, [{ user: `user:${E}`, relation: 'view_direct', object: `page:${p}` }])
    await publish(p, `${link(E)}`)
    expect(await bells(E, p)).toBe(1)
    expect((await listNotifications(db, fgaClient, { memberSub: E })).some((i) => i.pageId === p)).toBe(true)
    await deleteTuples(fgaClient, [{ user: `user:${E}`, relation: 'view_direct', object: `page:${p}` }])
    expect((await listNotifications(db, fgaClient, { memberSub: E })).some((i) => i.pageId === p)).toBe(false)
  }, 120_000)
})

describe('drain retries and idempotence', () => {
  it('retries a page whose page#space tuple is not written yet', async () => {
    const p = await newPage() // never published: no page#space tuple → 'not-ready'
    const id = await enqueueRaw(p, [C])
    await drainMentionScanOutbox(fgaClient, { id })
    const [row] = await pending(p)
    expect(row?.attempts, 'kept for a retry, attempts counted').toBe(1)
    expect(await bells(C, p)).toBe(0)
    // The publish writes page#space. Its own scan has nobody to enqueue (the published text names nobody).
    await publish(p, 'published now')
    await admin`UPDATE mention_scan_outbox SET next_attempt_at = now() - interval '1 second' WHERE id = ${id}`
    await drainMentionScanOutbox(fgaClient, { id })
    expect(await pending(p)).toEqual([])
    expect(await bells(C, p), 'delivered after the retry').toBe(1)
  }, 120_000)

  it('notifies once when the same row is processed twice at once', async () => {
    const p = await newPage()
    await publish(p, 'published')
    const id = await enqueueRaw(p, [B, C])
    const [r] = await admin<MentionScanRow[]>`SELECT id, tenant_id, page_id, actor_sub, member_ids, attempts FROM mention_scan_outbox WHERE id = ${id}`
    await Promise.all([processMentionScanRow(fgaClient, r!), processMentionScanRow(fgaClient, r!)])
    expect(await bells(B, p)).toBe(1)
    expect(await bells(C, p)).toBe(1)
    expect(await pending(p)).toEqual([])
  }, 120_000)

  it('notifies once when two rows name the same person', async () => {
    const p = await newPage()
    await publish(p, 'published')
    const a = await enqueueRaw(p, [D])
    const b = await enqueueRaw(p, [D])
    const rows = await admin<MentionScanRow[]>`SELECT id, tenant_id, page_id, actor_sub, member_ids, attempts FROM mention_scan_outbox WHERE id IN (${a}, ${b})`
    await Promise.all(rows.map((r) => processMentionScanRow(fgaClient, r)))
    expect(await bells(D, p)).toBe(1)
  }, 120_000)

  it('delivers once after a drain fails mid-row and retries', async () => {
    const p = await newPage()
    await publish(p, 'published')
    const id = await enqueueRaw(p, [F])
    const spy = vi.spyOn(fgaClient, 'batchCheck').mockRejectedValueOnce(new Error('store unavailable'))
    try { await drainMentionScanOutbox(fgaClient, { id }) } finally { spy.mockRestore() }
    expect((await pending(p)).length, 'the failed row is still queued').toBe(1)
    expect(await bells(F, p)).toBe(0)
    await admin`UPDATE mention_scan_outbox SET claimed_at = now() - interval '3 minutes' WHERE id = ${id}` // the claim went stale
    await drainMentionScanOutbox(fgaClient, { id })
    await drainMentionScanOutbox(fgaClient, { id })
    expect(await bells(F, p)).toBe(1)
    expect(await pending(p)).toEqual([])
  }, 120_000)
})

describe('limits are enforced and reported to the author', () => {
  it(`notifies at most ${BODY_MENTION_PUBLISH_CAP} new people and reports the rest`, async () => {
    const many = Array.from({ length: BODY_MENTION_PUBLISH_CAP + 1 }, (_, i) => `bm-many${i}-${STAMP}`)
    for (const sub of many) {
      const [r] = await admin<{ id: string }[]>`INSERT INTO members (tenant_id, sub, display_name) VALUES (${T.id}, ${sub}, ${sub}) RETURNING id`
      ids.set(sub, r!.id)
    }
    await ensureMembers(T.id, many)
    await writeTuples(fgaClient, many.map((sub) => ({ user: `user:${sub}`, relation: 'viewer', object: `space:${spaceId}` })))
    const p = await newPage()
    await setDraft(p, many.map((s) => link(s)).join(' '))
    const res = await app.inject({ method: 'POST', url: `/pages/${p}/publish`, headers: T.AUTH })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().mentionsNotNotified, 'the overflow is reported, never silent').toBe(1)
    const n = (await admin<{ n: number }[]>`
      SELECT count(DISTINCT n.member_sub)::int AS n FROM notifications n JOIN feed_events e ON e.id = n.event_id
      WHERE e.page_id = ${p} AND e.event_type = 'mention'`)[0]!.n
    expect(n).toBe(BODY_MENTION_PUBLISH_CAP)
    expect(await bells(many[many.length - 1]!, p), 'the last name in the text is the one dropped').toBe(0)
  }, 240_000)

  it('keeps the hourly bucket per author and per tenant', async () => {
    // Another tenant's full bucket for the same author changes nothing here.
    await app.valkey.set(bodyMentionBucketKey(T2.id, OWNER), '200', 'EX', 3600)
    const p1 = await newPage()
    const r1 = await publish(p1, `${link(B)}`)
    expect(r1.mentionsNotNotified).toBe(0)
    expect(await bells(B, p1)).toBe(1)
    // This tenant's bucket has one unit left: of three new people one is notified, two are reported.
    await app.valkey.set(bodyMentionBucketKey(T.id, OWNER), '199', 'EX', 3600)
    const p2 = await newPage()
    const r2 = await publish(p2, `${link(C)} ${link(D)} ${link(E)}`)
    expect(r2.mentionsNotNotified).toBe(2)
    expect(await bells(C, p2) + await bells(D, p2) + await bells(E, p2)).toBe(1)
    expect(await bells(C, p2), 'document order: the first name gets the last unit').toBe(1)
  }, 120_000)
})

describe('preferences apply unchanged to body mentions (source = body)', () => {
  it('honours the kill switch and the email_immediate preference', async () => {
    await admin`UPDATE members SET notifications_enabled = false WHERE tenant_id = ${T.id} AND sub = ${E}`
    await admin`UPDATE members SET email_immediate = false WHERE tenant_id = ${T.id} AND sub = ${F}`
    try {
      const mailsE = await mails(E)
      const mailsF = await mails(F)
      const p = await newPage()
      await publish(p, `${link(E)} ${link(F)}`)
      expect(await bells(E, p)).toBe(0)
      expect(await mails(E)).toBe(mailsE)
      expect(await bells(F, p)).toBe(1)
      expect(await mails(F)).toBe(mailsF)
    } finally {
      await admin`UPDATE members SET notifications_enabled = true, email_immediate = true WHERE tenant_id = ${T.id} AND sub IN (${E}, ${F})`
    }
  }, 120_000)
})

describe('POST /members/status', () => {
  it('returns live members of this tenant with canView for the page', async () => {
    const p = await newPage()
    await publish(p, 'status')
    const res = await app.inject({ method: 'POST', url: '/members/status', headers: T.H, payload: { ids: [ids.get(B), ids.get(X), ids.get(Z), 'not-an-id'], pageId: p } })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { live: string[]; canView: string[] }
    expect(body.live.sort()).toEqual([ids.get(B), ids.get(X)].sort())
    expect(body.canView).toEqual([ids.get(B)])
    const noPage = await app.inject({ method: 'POST', url: '/members/status', headers: T.H, payload: { ids: [ids.get(B)], pageId: '00000000-0000-0000-0000-000000000000' } })
    expect(noPage.statusCode, 'a page the caller cannot view is a uniform 404').toBe(404)
  }, 120_000)
})
