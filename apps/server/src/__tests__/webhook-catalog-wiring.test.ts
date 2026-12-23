// Covers the API server process only. Types emitted from a CLI or cron are excluded from egress or never
// deliverable (see `orphan-claim-sweep.ts`).
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { EVENT_CATALOG, emit } from '@wikistead/events'
import type { DomainEvent } from '@wikistead/events'
import { buildApp } from '../app.js'
import { bridgeShouldEnqueue, webhookPayload, ENQUEUED_IN_TRANSACTION } from '../webhooks/bridge.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const countRows = async (): Promise<number> =>
  (await admin<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM webhook_outbox WHERE tenant_id = ${TENANT}`)[0]!.n

afterAll(async () => { await admin.end() })

/** A minimal event of the given type. The bridge reads only `type` and `tenantId`. */
const eventOf = (type: string): DomainEvent =>
  ({ type, tenantId: 'tenant_dev', pageId: 'p1', actorId: 'user-1' }) as unknown as DomainEvent

const catalogued = Object.keys(EVENT_CATALOG)

describe('per-request auth events', () => {
  it('writes no outbox row for a request with an invalid bearer', async () => {
    // `resolvePrincipal` raises `auth.failed` for any malformed `Authorization` header. Writing these
    // would mean one INSERT per request, even for tenants without a hook.
    const app = await buildApp()
    try {
      await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${TENANT}`
      const before = await countRows()
      for (let i = 0; i < 5; i++) {
        await app.inject({ method: 'GET', url: '/spaces', headers: { host: 'dev.localhost', authorization: `Bearer not-a-real-token-${i}` } })
      }
      // the bus delivers to handlers through a resolved promise
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 25))
      expect(await countRows(), 'five refused requests wrote nothing to the outbox').toBe(before)
      const auth = await admin<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM webhook_outbox WHERE event_type LIKE 'auth.%'`
      expect(auth[0]!.n, 'no auth rows expected').toBe(0)
    } finally {
      await app.close()
    }
  }, 120_000)
})

describe('catalogued events reach the webhook outbox', () => {
  it('the event catalogue is not empty', () => {
    expect(catalogued.length, 'event catalogue is empty').toBeGreaterThan(50)
  })

  it('writes an emitted event to the outbox through the app', async () => {
    // Checks the subscription itself, via buildApp, emit and a table read.
    const app = await buildApp()
    try {
      const before = await countRows()
      emit({ type: 'page.renamed', tenantId: TENANT, pageId: 'wiring-catalog', actorId: 'user-1' })
      // the bus does not await its handlers
      await expect.poll(async () => (await countRows()) - before, { timeout: 5_000 }).toBeGreaterThan(0)
      const [row] = await admin<{ event_type: string; payload: { pageId?: string } }[]>`
        SELECT event_type, payload FROM webhook_outbox
         WHERE tenant_id = ${TENANT} AND payload->>'pageId' = 'wiring-catalog' LIMIT 1`
      expect(row?.event_type, 'unexpected event type').toBe('page.renamed')
      expect(row?.payload.pageId).toBe('wiring-catalog')
    } finally {
      await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${TENANT} AND payload->>'pageId' = 'wiring-catalog'`
      await app.close()
    }
  }, 60_000)

  it('skips exactly the expected types', () => {
    // A type is skipped either because a transactional call site already enqueues it
    // (`ENQUEUED_IN_TRANSACTION`, checked below) or because it is excluded from egress. The excluded
    // types are listed here, independently of `egress.ts`, so an accidental verdict change shows.
    const RULED_OUT = [
      'auth.success', // emitted per request with any bearer
      'auth.failed',
      'tenant.oidc_recovered', // carries the operator's identifier
      'tenant.login_methods_recovered',
      'tenant.saml_recovered',
    ] as const
    const skipped = catalogued.filter((type) => !bridgeShouldEnqueue(eventOf(type)))
    expect(skipped.sort()).toEqual([...ENQUEUED_IN_TRANSACTION, ...RULED_OUT].sort())
  })

  it('builds the payload without the row columns', () => {
    const payload = webhookPayload({
      type: 'page.renamed', tenantId: 'tenant_dev', pageId: 'p1', actorId: 'user-1',
    } as DomainEvent)
    expect(payload.pageId).toBe('p1')
    expect(payload.actorId).toBe('user-1')
    // `occurredAt` is stamped by the outbox writer, which all three paths use (see
    // webhook-egress-verdicts).
    expect(payload, 'occurredAt should not be set here').not.toHaveProperty('occurredAt')
    // `type` and `tenantId` are `webhook_outbox` columns.
    expect(payload).not.toHaveProperty('type')
    expect(payload).not.toHaveProperty('tenantId')
  })

  it('has page.renamed and page.moved instead of page.updated', () => {
    // `page.updated` fired on rename and move but not on body changes, so it was split.
    expect(catalogued).toContain('page.renamed')
    expect(catalogued).toContain('page.moved')
    expect(catalogued, 'page.updated should not exist').not.toContain('page.updated')
  })
})
