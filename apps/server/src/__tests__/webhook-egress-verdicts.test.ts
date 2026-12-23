// Per-event-type webhook egress: send, strip some fields, or drop. The `Record<DomainEvent['type'], …>`
// table does not compile until a new event has an entry. These check the entries and the outbox write.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { EVENT_CATALOG, registerActorKeyResolver, resetActorKeyResolver } from '@wikistead/events'
import type { DomainEvent } from '@wikistead/events'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { EGRESS, egressVerdict } from '../webhooks/egress.js'
import { pageEventDisposition } from '../page-disposition.js'
import { fgaClient } from '@wikistead/authz'
import { bridgeShouldEnqueue } from '../webhooks/bridge.js'
import { enqueueWebhookOutbox } from '../routes/webhooks.js'

const catalogued = Object.keys(EVENT_CATALOG) as DomainEvent['type'][]
const event = (type: string, rest: Record<string, unknown> = {}) =>
  ({ type, tenantId: 'tenant_dev', ...rest }) as unknown as DomainEvent

// `strip` cases are asserted on the stored row: only one of the three paths to it goes through the
// bridge, so these write through the shared outbox writer.
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let tenant: Tenant, db: TenantDb

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id} AND payload->>'extraField' IS NOT NULL`.catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 60_000)

/** Write one event through the outbox writer and return the stored payload. */
async function storedPayload(type: DomainEvent['type'], payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const id = await db.tx((tx) => enqueueWebhookOutbox(tx, { tenantId: tenant.id, eventType: type, payload }))
  if (id === null) return null
  const [row] = await admin<{ payload: Record<string, unknown> }[]>`SELECT payload FROM webhook_outbox WHERE id = ${id}`
  await admin`DELETE FROM webhook_outbox WHERE id = ${id}`
  return row!.payload
}

describe('verdict coverage', () => {
  it('the event catalogue is not empty', () => {
    expect(catalogued.length, 'event catalogue is empty').toBeGreaterThan(50)
  })

  it('has exactly one verdict per catalogued type', () => {
    // The type checks this too, but a removed catalogue entry would leave a stale row that still compiles.
    expect(Object.keys(EGRESS).sort()).toEqual([...catalogued].sort())
    console.error(`egress verdicts: ${catalogued.length} catalogued type(s), ${Object.keys(EGRESS).length} verdict(s)`)
  })

  it('records how many types are sent, stripped and dropped', () => {
    const by = (k: string) => catalogued.filter((t) => egressVerdict(t).kind === k).length
    // Makes a change that turns everything into `send` visible.
    expect(by('drop'), 'the three operator events and both auth events').toBe(5)
    expect(by('redact'), 'member.locked and the orphan-draft trio').toBe(4)
    expect(by('send') + by('drop') + by('redact')).toBe(catalogued.length)
  })
})

describe('break-glass events are not sent', () => {
  const OPERATOR_EVENTS = ['tenant.oidc_recovered', 'tenant.login_methods_recovered', 'tenant.saml_recovered'] as const

  it('all three are refused by the bridge', () => {
    for (const type of OPERATOR_EVENTS) {
      expect(egressVerdict(type).kind, type).toBe('drop')
      expect(bridgeShouldEnqueue(event(type, { operator: 'alice' })), `${type} must not reach the outbox`).toBe(false)
    }
  })

  it('gives operator identity as the reason', () => {
    // `vendor.access` tells a tenant that staff touched their data without naming the person. These
    // three name the operator and would reach plans that cannot see the redacted feed.
    for (const type of OPERATOR_EVENTS) {
      const v = egressVerdict(type)
      expect(v.kind === 'drop' && v.why).toMatch(/operator id/)
    }
    expect(egressVerdict('vendor.access').kind, 'the redacted sibling still ships').toBe('send')
  })
})

describe('member.locked does not send the typed identifier', () => {
  it('sends the event without the identifier', async () => {
    expect(egressVerdict('member.locked').kind).toBe('redact')
    const payload = await storedPayload('member.locked', { identifier: 'victim@example.com', occurredAt: '2026-01-01T00:00:00.000Z' })
    // The lockout itself is useful. The identifier is unauthenticated input and must not be POSTed to
    // a tenant-configured URL.
    expect(payload, 'row should be written').not.toBeNull()
    expect(payload).not.toHaveProperty('identifier')
    expect(payload!.occurredAt, 'occurredAt missing').toBeTruthy()
  })
})

describe('orphan-draft events are sent without the page id', () => {
  const TRIO = ['orphan_draft.claimed', 'orphan_draft.reassigned', 'orphan_draft.claim_expired'] as const
  const everything = {
    pageId: 'page-egress', actorId: 'admin-1', adminSub: 'admin-1', newOwner: 'user:someone',
    expiresAt: '2026-01-01T00:00:00.000Z', occurredAt: '2026-01-01T00:00:00.000Z',
  }

  it('strips the page id and still writes the row', async () => {
    for (const type of TRIO) {
      expect(egressVerdict(type).kind, type).toBe('redact')
      const payload = await storedPayload(type, everything)
      expect(payload, `${type}: row should be written`).not.toBeNull()
      expect(payload, type).not.toHaveProperty('pageId')
      expect(payload!.occurredAt, `${type}: occurredAt missing`).toBeTruthy()
    }
  })

  // `pageEventDisposition` reads `payload.pageId`, and an orphan draft is never published, so with the
  // id present these would be retried six times as not-ready and then dropped.
  it('makes them deliverable', async () => {
    const payload = await storedPayload('orphan_draft.claimed', everything)
    expect(await pageEventDisposition(fgaClient, payload!), 'no page id in the row → not a page event').toBe('deliver')
  })

  // The strip applies only to these three types. Other page events still carry the id and are gated.
  it('still gates other page events with the same id', async () => {
    const gated = await storedPayload('page.renamed', { pageId: 'page-egress', actorId: 'admin-1' })
    expect(gated, 'page.renamed should carry its page id').toHaveProperty('pageId')
    expect(await pageEventDisposition(fgaClient, gated!), 'an unlinked page is not deliverable').not.toBe('deliver')
  })
})

describe('reset events and the lockout', () => {
  it('sends the reset window and its subject', async () => {
    // Consistent with `member.password_changed`, `member.factor_removed` and `member.factors_reset`,
    // which also send targetSub.
    for (const type of ['member.password_reset_requested', 'member.password_reset_completed'] as const) {
      expect(egressVerdict(type).kind, type).toBe('send')
      const payload = await storedPayload(type, { targetSub: 'user-42', actorId: 'admin-1', occurredAt: '2026-01-01T00:00:00.000Z' })
      expect(payload, `${type}: row should be written`).not.toBeNull()
      expect(payload, type).toHaveProperty('targetSub', 'user-42')
    }
  })

  // member.locked never gets targetSub, even when the identifier resolves. Kept next to the reset
  // events so a change to one is checked against the other.
  it('still strips the identifier from member.locked', async () => {
    expect(egressVerdict('member.locked').kind).toBe('redact')
    // The input includes a `targetSub`, which is also stripped.
    const payload = await storedPayload('member.locked', { identifier: 'victim@example.com', targetSub: 'user-42', occurredAt: '2026-01-01T00:00:00.000Z' })
    expect(payload, 'row should be written').not.toBeNull()
    expect(payload).not.toHaveProperty('identifier')
    expect(payload).not.toHaveProperty('targetSub')
    // Assert the full allow-list so any newly added field needs a decision.
    expect(Object.keys(payload!).sort()).toEqual(['occurredAt'])
  })

  it('sends the other security events', () => {
    // Webhooks are available from Pro and the audit ledger only on the top tier, so the webhook may be
    // the tenant's only copy.
    for (const type of ['member.factor_removed', 'member.recovery_codes_minted', 'member.password_removed'] as const) {
      expect(egressVerdict(type).kind, type).toBe('send')
    }
  })
})

describe('auth events are not sent', () => {
  it('both are refused', () => {
    for (const type of ['auth.success', 'auth.failed'] as const) {
      expect(egressVerdict(type).kind, type).toBe('drop')
      expect(bridgeShouldEnqueue(event(type, { method: 'oidc' })), type).toBe(false)
    }
  })

  it('gives per-request volume as the reason', () => {
    // Every guest HTTP call carries a bearer, so each keystroke flush or attachment fetch would be an
    // outbox INSERT, and tenants with a hook would get one outbound POST per request.
    for (const type of ['auth.success', 'auth.failed'] as const) {
      const v = egressVerdict(type)
      expect(v.kind === 'drop' && v.why).toMatch(/per request/)
    }
  })
})

describe('verdicts are applied before the row is stored', () => {
  it('leaves stripped fields out of the stored row', async () => {
    // Stripping at drain time is too late: the outbox row outlives the request.
    const payload = await storedPayload('member.locked', { identifier: 'x@example.com', occurredAt: '2026-01-01T00:00:00.000Z' })
    expect(Object.keys(payload!).sort()).toEqual(['occurredAt'])
  })

  it('drops fields the verdict does not list', async () => {
    // Spreading the whole event would send any newly added field. `extraField` is declared nowhere.
    const payload = await storedPayload('page.created', { pageId: 'p1', spaceId: 's1', actorId: 'u1', extraField: 'must not travel' })
    expect(payload, 'event should be sent').not.toBeNull()
    expect(payload!.pageId, 'listed field missing').toBe('p1')
    expect(payload, 'unlisted field was sent').not.toHaveProperty('extraField')
  })

  it('keeps type and tenantId out of a `send` payload', async () => {
    // They are row columns, so repeating them in the payload allows two different values.
    const payload = await storedPayload('page.created', { pageId: 'p1', spaceId: 's1', actorId: 'u1', type: 'page.created', tenantId: tenant.id })
    expect(payload).not.toHaveProperty('type')
    expect(payload).not.toHaveProperty('tenantId')
    expect(payload!.pageId).toBe('p1')
  })

  it('sends actorKeyId', async () => {
    // A conditional type adds the field to every event with an `actorId`, so no union member declares
    // it, and a declared-fields table alone would strip it.
    const payload = await storedPayload('page.created', { pageId: 'p1', actorId: 'u1', actorKeyId: 'key-1' })
    expect(payload!.actorKeyId, 'actorKeyId missing').toBe('key-1')
  })

  it('stamps occurredAt on every path, including those that skip the bridge', async () => {
    // Stamping only in the bridge would miss the two transactional call sites and the CLI.
    for (const type of ['api_key.revoked', 'orphan_draft.claim_expired'] as const) {
      const payload = await storedPayload(type, type === 'api_key.revoked'
        ? { keyId: 'k1', actorId: 'admin-1', ownerId: 'member-1' }
        : { pageId: 'p1', adminSub: 'admin-1' })
      expect(payload!.occurredAt, `${type} missing occurredAt`).toBeTruthy()
    }
  })

  it('stamps actorKeyId on paths that skip the event bus', async () => {
    // The publish path skips the bus, so the writer asks the same resolver `emit` uses. The key is
    // supplied through the resolver, keeping it out of the payload, so that the stamp itself is exercised.
    registerActorKeyResolver(() => 'key-from-the-request')
    try {
      const payload = await storedPayload('page.published', { pageId: 'p1', revisionId: 'r1', actorId: 'u1' })
      expect(payload!.actorKeyId, 'actorKeyId missing on the publish path').toBe('key-from-the-request')
    } finally {
      resetActorKeyResolver()
    }
  })

  it('does not overwrite an actorKeyId the caller set', async () => {
    // The stamp only fills a missing value.
    registerActorKeyResolver(() => 'the-ambient-one')
    try {
      const payload = await storedPayload('page.published', { pageId: 'p1', revisionId: 'r1', actorId: 'u1', actorKeyId: 'the-one-on-the-event' })
      expect(payload!.actorKeyId).toBe('the-one-on-the-event')
    } finally {
      resetActorKeyResolver()
    }
  })

  it('writes no row for a dropped type on either path', async () => {
    // Some event types do not go through the bridge, so the outbox writer must refuse them too.
    for (const type of ['auth.success', 'auth.failed'] as const) {
      expect(bridgeShouldEnqueue(event(type, { method: 'oidc' })), `${type}: the bridge refuses`).toBe(false)
      expect(await storedPayload(type, { method: 'oidc' }), `${type}: and no row is written`).toBeNull()
    }
  })
})

describe('member.signed_in sends the sign-in method but never the operator identity', () => {
  it('sends targetSub and door for every sign-in method', async () => {
    // Other events already send targetSub, so `door` adds no new disclosure, and it is what shows a
    // sign-in without 2FA as it happens.
    for (const door of ['local', 'local+factor', 'federated', 'operator'] as const) {
      expect(egressVerdict('member.signed_in').kind).toBe('send')
      const payload = await storedPayload('member.signed_in', { actorId: 'user-42', targetSub: 'user-42', door, occurredAt: '2026-01-01T00:00:00.000Z' })
      expect(payload, 'row should be written').not.toBeNull()
      expect(payload).toHaveProperty('targetSub', 'user-42')
      expect(payload).toHaveProperty('door', door)
    }
  })

  // `door: 'operator'` may say that a break-glass sign-in happened but never which operator. The union
  // has no operator field. The allow-list is asserted so adding one needs a decision.
  it('strips operator identity from an operator sign-in', async () => {
    const payload = await storedPayload('member.signed_in', {
      actorId: 'user-42', targetSub: 'user-42', door: 'operator', occurredAt: '2026-01-01T00:00:00.000Z',
      operator: 'alice', operatorId: 'alice', operatorSub: 'alice',
    })
    expect(payload, 'row should be written').not.toBeNull()
    expect(payload, 'operator identity was sent').not.toHaveProperty('operator')
    expect(payload).not.toHaveProperty('operatorId')
    expect(payload).not.toHaveProperty('operatorSub')
    expect(Object.keys(payload!).sort()).toEqual(['actorId', 'door', 'occurredAt', 'targetSub'])
  })

  // Check `egress.ts` itself: the catalog.ts description can drift unnoticed.
  it('differs from auth.success in its verdict', () => {
    expect(egressVerdict('auth.success').kind, 'per-request auth pass: undelivered').toBe('drop')
    expect(egressVerdict('member.signed_in').kind, 'session established: delivered').toBe('send')
  })
})
