// Successful delivery needs an external receiver (the SSRF guard blocks localhost), so it is not covered here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { createWebhook, listWebhooks, enqueueWebhookOutbox, drainWebhookOutbox, fanOutWebhookOutbox } from '../routes/webhooks.js'
import { decryptSecret } from '../auth/secret-crypto.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let tenant: Tenant, db: TenantDb, spaceId: string, pubPage: string, privPage: string
const hookIds: string[] = []

async function outboxCount(tenantId: string): Promise<number> {
  const [r] = await admin<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM webhook_outbox WHERE tenant_id = ${tenantId}`
  return r!.n
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'wh-space' })).id
  pubPage = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'Published' })).id
  privPage = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'Private' })).id
  // Clear the whole outbox: other suites leave page.published rows in not-ready retry, which can fill the
  // drain's batch of 20 ahead of this test's row. This suite runs only on the isolated test stack.
  await admin`DELETE FROM webhook_outbox`
  await admin`DELETE FROM webhook_deliveries` // the per-endpoint queue can fill the batch too
  await admin`UPDATE pages SET published_at = now() WHERE id IN (${pubPage}, ${privPage})`
  await writeTuples(fgaClient, [
    { user: `space:${spaceId}`, relation: 'space', object: `page:${pubPage}` }, // published and linked: deliverable
    { user: `space:${spaceId}`, relation: 'space', object: `page:${privPage}` },
    { user: 'user:*', relation: 'private', object: `page:${privPage}` }, // private: not deliverable
    { user: 'share_link:*', relation: 'private', object: `page:${privPage}` },
  ])
}, 60_000)

afterAll(async () => {
  for (const id of hookIds) await admin`DELETE FROM webhooks WHERE id = ${id}`.catch(() => {})
  await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`.catch(() => {})
  await admin`DELETE FROM webhook_deliveries WHERE tenant_id = ${tenant.id}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 60_000)

describe('createWebhook (creation gate)', () => {
  it('rejects non-https urls, encrypts the secret and returns it once', async () => {
    await expect(createWebhook(db, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', url: 'http://example.com/hook' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'webhook_url_not_https' }) // the code the admin UI translates
    const { id, secret } = await createWebhook(db, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', url: 'https://example.com/hook' })
    hookIds.push(id)
    expect(secret).toBeTruthy()
    const [row] = await admin<{ secret_enc: string }[]>`SELECT secret_enc FROM webhooks WHERE id = ${id}`
    expect(row!.secret_enc).not.toBe(secret) // encrypted at rest
    expect(decryptSecret(row!.secret_enc)).toBe(secret) // round-trips to the returned secret
    // the list is paged and never exposes the secret
    const { webhooks } = await listWebhooks(db)
    expect(Object.keys(webhooks[0]!).sort(), 'camelCase members only').toEqual(['active', 'createdAt', 'disabledAt', 'disabledReason', 'eventFilter', 'failureCount', 'id', 'lastFailure', 'lastFailureAt', 'lastSuccessAt', 'url'])
    expect(Object.keys(webhooks[0]!)).not.toContain('secret_enc')
    expect(Object.keys(webhooks[0]!)).not.toContain('secret')
  })
})

describe('enqueueWebhookOutbox (in-tx reliability)', () => {
  it('enqueues no outbox row when the transaction rolls back', async () => {
    const before = await outboxCount(tenant.id)
    await db.tx(async (tx) => {
      await enqueueWebhookOutbox(tx, { tenantId: tenant.id, eventType: 'page.published', payload: { pageId: pubPage } })
      throw new Error('rollback') // the enqueue must roll back with the operation
    }).catch(() => {})
    expect(await outboxCount(tenant.id)).toBe(before)
  })
})

describe('drain visibility and SSRF', () => {
  it('drops a private-page event without delivering it', async () => {
    // a hook with a blocked URL, which must not even be attempted
    const { id } = await createWebhook(db, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', url: 'https://127.0.0.1/hook' })
    hookIds.push(id)
    await db.tx((tx) => enqueueWebhookOutbox(tx, { tenantId: tenant.id, eventType: 'page.made_private', payload: { pageId: privPage } }))
    await drainWebhookOutbox(fgaClient)
    expect(await outboxCount(tenant.id)).toBe(0) // dropped without a retry
    const [hook] = await admin<{ failure_count: number }[]>`SELECT failure_count FROM webhooks WHERE id = ${id}`
    expect(hook!.failure_count).toBe(0) // no delivery attempt
  })

  it('retries a page.published whose page#space link is not written yet', async () => {
    // The page#space write follows the publish transaction, so the outbox row can arrive first. It must
    // be rescheduled, and it must be neither dropped nor delivered while unlinked.
    const notLinked = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'RacePending' })).id
    await admin`UPDATE pages SET published_at = now() WHERE id = ${notLinked}` // no page#space tuple, no private marker
    const { id } = await createWebhook(db, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', url: 'https://127.0.0.1/hook' })
    hookIds.push(id)
    await db.tx((tx) => enqueueWebhookOutbox(tx, { tenantId: tenant.id, eventType: 'page.published', payload: { pageId: notLinked } }))
    await drainWebhookOutbox(fgaClient)
    const rows = await admin<{ attempts: number; next_attempt_at: Date }[]>`SELECT attempts, next_attempt_at FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    expect(rows.length).toBe(1) // kept for retry
    expect(rows[0]!.attempts).toBe(1) // one attempt burned, rescheduled with backoff
    expect(rows[0]!.next_attempt_at.getTime()).toBeGreaterThan(Date.now()) // backed off
    const [hook] = await admin<{ failure_count: number }[]>`SELECT failure_count FROM webhooks WHERE id = ${id}`
    expect(hook!.failure_count).toBe(0) // not delivered
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
  })

  it('fails every attempt to a blocked URL without disabling on attempt count', async () => {
    const { id } = await createWebhook(db, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', url: 'https://127.0.0.1/blocked' })
    hookIds.push(id)
    // The SSRF-safe client blocks 127.0.0.1. Only a given-up delivery disables a hook. The attempt count alone does not.
    for (let i = 0; i < 10; i++) {
      await db.tx((tx) => enqueueWebhookOutbox(tx, { tenantId: tenant.id, eventType: 'page.published', payload: { pageId: pubPage } }))
      await drainWebhookOutbox(fgaClient) // ten failed attempts, none given up
    }
    const [hook] = await admin<{ active: boolean; failure_count: number; last_failure: string | null }[]>`SELECT active, failure_count, last_failure FROM webhooks WHERE id = ${id}`
    expect(hook!.failure_count).toBeGreaterThan(0) // the blocked URL never succeeded
    expect(hook!.last_failure).toBe('ssrf_blocked') // an error class, never a message
    expect(hook!.active).toBe(true)
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    await admin`DELETE FROM webhook_deliveries WHERE tenant_id = ${tenant.id}`
  })
})

// Uses `member.added`, a catalogued type without `pageId`, so the disposition check has nothing to
// suppress and only the lease is tested.
describe('drain lease', () => {
  const eventRow = (tx: Parameters<Parameters<typeof db.tx>[0]>[0]) =>
    enqueueWebhookOutbox(tx, { tenantId: tenant.id, eventType: 'member.added', payload: { targetSub: 'user:x', role: 'member', via: 'invite' } })

  it('skips a fresh claim and re-claims a stale one', async () => {
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    await db.tx(async (tx) => { await eventRow(tx) })
    // another worker's fresh claim must be skipped
    await admin`UPDATE webhook_outbox SET claimed_at = now() WHERE tenant_id = ${tenant.id}`
    expect(await fanOutWebhookOutbox(fgaClient)).toBe(0)
    expect(await outboxCount(tenant.id)).toBe(1) // untouched
    // age the claim past the stale window: it is re-claimed and processed
    await admin`UPDATE webhook_outbox SET claimed_at = now() - interval '3 minutes' WHERE tenant_id = ${tenant.id}`
    expect(await fanOutWebhookOutbox(fgaClient)).toBe(1)
    expect(await outboxCount(tenant.id)).toBe(0)
  })

  it('releases the claim with backoff after a failed delivery', async () => {
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    await admin`DELETE FROM webhook_deliveries WHERE tenant_id = ${tenant.id}`
    await admin`UPDATE webhooks SET active = FALSE WHERE tenant_id = ${tenant.id}`
    // an SSRF-blocked hook: the failed delivery must be rescheduled and released
    const hook = await createWebhook(db, { tenantId: tenant.id, plan: 'business', userId: 'dev-user', url: 'https://127.0.0.1/blocked-webhooks', eventFilter: null })
    hookIds.push(hook.id)
    await db.tx(async (tx) => { await eventRow(tx) })
    expect(await drainWebhookOutbox(fgaClient)).toBe(2) // one event fanned out, one delivery attempted
    expect(await outboxCount(tenant.id)).toBe(0) // the event row is gone and the delivery row holds the retries
    const [row] = await admin<{ claimed_at: string | null; attempts: number; due: boolean; status: string }[]>`
      SELECT claimed_at, attempts, next_attempt_at > now() AS due, status FROM webhook_deliveries WHERE tenant_id = ${tenant.id}`
    expect(row).toBeTruthy()
    expect(row!.claimed_at).toBeNull() // the claim is released and backoff schedules the retry
    expect(row!.attempts).toBe(1)
    expect(row!.status).toBe('pending')
    expect(row!.due).toBe(true) // rescheduled into the future
    await admin`DELETE FROM webhook_deliveries WHERE tenant_id = ${tenant.id}`
    await admin`UPDATE webhooks SET active = FALSE WHERE id = ${hook.id}`
  })
})
