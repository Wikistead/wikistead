import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { registerEmailDriver, registerEmailDriverResolver, type EmailMessage } from '@wikistead/hooks'
import { createSpace, deleteSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { fanOutFeedEvent } from '../routes/notifications.js'
import { drainEmailOutbox } from '../email/outbox.js'
import { produceDigestJobs } from '../email/digest.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const W1 = `dg-w1-${STAMP}` // digest-opted watcher
const W2 = `dg-w2-${STAMP}` // default (digest off)

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageA = ''
let pageB = ''

let sent: EmailMessage[] = []
const capture = { send: async (m: EmailMessage) => { sent.push(m) } }

beforeAll(async () => {
  process.env.WKS_PUBLIC_BASE_URL ??= 'http://digest.test'
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `dg-${STAMP}` })).id
  pageA = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `Digest A ${STAMP}` })).id
  pageB = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `Digest B ${STAMP}` })).id
  for (const p of [pageA, pageB]) await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: p, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  for (const sub of [W1, W2]) {
    await adminPool`INSERT INTO members (tenant_id, sub, display_name, email) VALUES (${TENANT}, ${sub}, ${sub}, ${`${sub}@t.test`})`
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: `user:${sub}`, capability: 'view', plan: 'business' })
    await adminPool`INSERT INTO watches (tenant_id, member_sub, resource_type, resource_id) VALUES (${TENANT}, ${sub}, 'space', ${spaceId})`
  }
  await adminPool`UPDATE members SET email_digest = true WHERE tenant_id = ${TENANT} AND sub = ${W1}`
}, 120_000)

afterAll(async () => {
  await adminPool`DELETE FROM email_outbox WHERE tenant_id = ${TENANT} AND member_sub LIKE ${'dg-w%-' + STAMP}`.catch(() => {})
  await adminPool`DELETE FROM watches WHERE tenant_id = ${TENANT} AND member_sub LIKE ${'dg-w%-' + STAMP}`.catch(() => {})
  await adminPool`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub LIKE ${'dg-w%-' + STAMP}`.catch(() => {})
  for (const p of [pageA, pageB]) await deletePage(db, fgaClient, app.searchDriver, { pageId: p, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await adminPool`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

beforeEach(() => {
  sent = []
  registerEmailDriverResolver(() => null)
  // @ts-expect-error deliberate reset of the boot-time slot
  registerEmailDriver(null)
})

// The digest body derives from the stored `eventType`, so fixtures use only types the product writes.
const emitPublished = (pageId: string) =>
  db.tx((tx) => fanOutFeedEvent(tx, { tenantId: TENANT, eventType: 'page.published', pageId, spaceId, actor: 'user:someone-else', publishedAt: new Date(), log: { warn: () => {} } }))
const outboxOf = (sub: string) => adminPool<{ id: string }[]>`SELECT id FROM email_outbox WHERE tenant_id = ${TENANT} AND member_sub = ${sub}`
const resetDaily = () => adminPool`UPDATE members SET email_digest_last_at = NULL WHERE tenant_id = ${TENANT} AND sub = ${W1}`
const forceDue = () => adminPool`UPDATE email_outbox SET next_attempt_at = now() - interval '1 second' WHERE tenant_id = ${TENANT} AND member_sub LIKE ${'dg-w%-' + STAMP}`
const drain = () => drainEmailOutbox({ fallback: capture, log: () => {}, batch: 50 })

describe('digest', () => {
  it('one rollup per opted-in member, no re-sends, produced at most once a day', async () => {
    await emitPublished(pageA)
    await emitPublished(pageB)
    const produced = await produceDigestJobs()
    expect(produced, 'exactly one job (W1); the default-off watcher produces nothing').toBe(1)
    expect((await outboxOf(W2)).length, 'email_digest=false: nothing despite watching').toBe(0)
    expect(await produceDigestJobs(), 'a second pass in the same day enqueues nothing').toBe(0)
    await forceDue()
    await drain()
    expect(sent.length).toBe(1)
    expect(sent[0]!.to).toBe(`${W1}@t.test`)
    expect(sent[0]!.subject).toContain('2 update')
    expect(sent[0]!.text).toContain(`Digest A ${STAMP}`)
    expect(sent[0]!.text).toContain(`Digest B ${STAMP}`)
    // Check only that no dotted identifier appears, which leaves the wording free to change.
    for (const line of sent[0]!.text.split('\n')) {
      const before = line.split(':')[0] ?? ''
      expect(/^[a-z_]+\.[a-z_]+$/.test(before.trim()), `an internal identifier is in the email: ${line}`).toBe(false)
    }
    expect(sent[0]!.text).toContain(`/p/${pageA}`)
    // Consumed: producing again with the daily guard lifted finds nothing new.
    await resetDaily()
    expect(await produceDigestJobs(), 'stamped items never rebuild a digest').toBe(0)
  }, 120_000)

  it('a not-ready item waits for the next window while others send', async () => {
    await emitPublished(pageA)
    await emitPublished(pageB)
    // Force a not-ready state by removing pageB's space link.
    const linkTuple = [{ user: `space:${spaceId}`, relation: 'space', object: `page:${pageB}` }]
    await deleteTuples(fgaClient, linkTuple)
    await resetDaily()
    expect(await produceDigestJobs()).toBe(1)
    await forceDue()
    await drain()
    expect(sent.length, 'the confirmed sibling sends').toBe(1)
    expect(sent[0]!.text).toContain(`Digest A ${STAMP}`)
    expect(sent[0]!.text, 'the not-ready item is left out').not.toContain(`Digest B ${STAMP}`)
    // Restoring the link sends the carried-over item alone in the next window.
    await writeTuples(fgaClient, linkTuple)
    await resetDaily()
    sent = []
    expect(await produceDigestJobs(), 'the carried item re-produces').toBe(1)
    await forceDue()
    await drain()
    expect(sent.length).toBe(1)
    expect(sent[0]!.text, 'the once-not-ready item arrives').toContain(`Digest B ${STAMP}`)
    expect(sent[0]!.text, 'its confirmed sibling is not re-sent').not.toContain(`Digest A ${STAMP}`)
  }, 120_000)

  it('suppressed items are consumed, and an empty digest is not sent', async () => {
    const { setPagePrivate } = await import('../routes/pages.js')
    await emitPublished(pageA)
    await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: pageA, tenantId: TENANT, userId: OWNER, plan: 'business' })
    try {
      await resetDaily()
      expect(await produceDigestJobs(), 'the job produces (the row exists)').toBe(1)
      await forceDue()
      await drain()
      expect(sent.length, 'the only item was private, so nothing sends').toBe(0)
      expect((await outboxOf(W1)).length, 'the job is consumed, not parked').toBe(0)
      await resetDaily()
      expect(await produceDigestJobs(), 'the suppressed item is not rebuilt').toBe(0)
    } finally {
      const { unsetPagePrivate } = await import('../routes/pages.js')
      await unsetPagePrivate(db, fgaClient, app.searchDriver, { pageId: pageA, tenantId: TENANT, userId: OWNER, plan: 'business' }).catch(() => {})
    }
  }, 120_000)

  // `feed_events.event_type` is plain text, so legacy rows can hold types the label table lacks.
  // Such a row is inserted directly, further down. The `ja` case checks that no English is left,
  // including the builder's own markup.
  it("a `ja` recipient receives the whole digest in Japanese, markup included", async () => {
    await adminPool`UPDATE members SET locale = 'ja' WHERE tenant_id = ${TENANT} AND sub = ${W1}`
    try {
      await emitPublished(pageA)
      await resetDaily()
      expect(await produceDigestJobs(), 'one job for the ja recipient').toBe(1)
      await forceDue()
      await drain()
      expect(sent.length).toBe(1)
      expect(sent[0]!.subject, 'the subject line').toContain('更新のまとめ')
      expect(sent[0]!.text, 'the unsubscribe footer').toContain('このメールの配信を停止する')
      // Strip what is deliberately untranslated: markup, links, fixture titles and the product name.
      const readerWords = (s: string): string[] =>
        (s.replace(/<style>.*?<\/style>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+/g, ' ')
          .split(`Digest A ${STAMP}`).join(' ').split(`Digest B ${STAMP}`).join(' ')
          .split('Wikistead').join(' ').match(/[A-Za-z]{3,}/g) ?? [])
      expect(readerWords(sent[0]!.text), 'the text part').toEqual([])
      expect(readerWords(sent[0]!.html ?? ''), 'the html part, including the link label').toEqual([])
    } finally {
      await adminPool`UPDATE members SET locale = NULL WHERE tenant_id = ${TENANT} AND sub = ${W1}`
    }
  }, 120_000)

  it('an event kind missing from the label table is still described in words', async () => {
    const legacy = 'page.frobnicated'
    const [ev] = await adminPool<{ id: string }[]>`
      INSERT INTO feed_events (tenant_id, event_type, page_id, space_id, actor)
      VALUES (${TENANT}, ${legacy}, ${pageA}, ${spaceId}, ${'user:someone-else'}) RETURNING id`
    await adminPool`
      INSERT INTO notifications (tenant_id, member_sub, event_id) VALUES (${TENANT}, ${W1}, ${ev!.id})`
    await resetDaily()
    expect(await produceDigestJobs(), 'the unnamed kind still produces a digest').toBe(1)
    await forceDue()
    await drain()
    expect(sent.length).toBe(1)
    expect(sent[0]!.text, 'the identifier is not shown').not.toContain(legacy)
    expect(sent[0]!.text, 'the item is still listed').toContain(`Digest A ${STAMP}`)
  }, 120_000)
})
