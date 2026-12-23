// The receiver is a recorder injected as the transport (the SSRF guard blocks loopback), and time is faked.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import postgres from 'postgres'
import IORedis from 'ioredis'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { ensureMembers } from './helpers/membership.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { registerAuditSink } from '../audit/sink.js'
import { decryptSecret } from '../auth/secret-crypto.js'
import { buildApp } from '../app.js'
import {
  createWebhook, deleteWebhook, enqueueWebhookOutbox, drainWebhookOutbox, drainWebhookDeliveries, fanOutWebhookOutbox,
  webhookRetryDelayMs, WEBHOOK_HEADERS, WEBHOOK_RETRY_DELAYS_MS, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_USER_AGENT, type WebhookSend,
} from '../routes/webhooks.js'
import { WEBHOOK_DISABLED_ADMIN_CLASS } from '../email/webhook-disabled-classes.js'
import { buildWebhookDisabledAdminEmail } from '../email/webhook-disabled-admin-builder.js'
import { LANGS } from '../locale.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)

let A: PrivateTenant   // a business tenant with webhooks
let B: PrivateTenant   // a second tenant, on a plan the test strips of webhooks
let tenantA: Tenant
let db: TenantDb
let app: FastifyInstance
let memberCookie: string
const auditCalls: { action: string; actor: string; target?: string; changes?: unknown }[] = []

// ── the receiver: records every attempt and answers per URL ──────────────────
interface Call { url: string; headers: Record<string, string>; body: string }
let calls: Call[]
let answers: Record<string, number> // url → status, defaulting to 200
const send: WebhookSend = async (url, init) => {
  calls.push({ url, headers: init.headers, body: init.body })
  return { status: answers[url] ?? 200 }
}
const callsTo = (url: string) => calls.filter((c) => c.url === url)

// ── the clock the test moves ─────────────────────────────────────────────────
let clock: Date
const now = () => new Date(clock)
const advance = (ms: number) => { clock = new Date(clock.getTime() + ms) }
const noJitter = () => 0.5 // (0.5 * 2 - 1) = 0: the nominal delay

const drain = (extra: Record<string, unknown> = {}) =>
  drainWebhookOutbox(fgaClient, { tenantId: A.id, batch: 500, send, now, random: noJitter, ...extra })
/** Make every pending delivery of this tenant due now (due-ness uses the database clock). */
const makeDue = () => admin`UPDATE webhook_deliveries SET next_attempt_at = now() - interval '1 second', claimed_at = NULL WHERE tenant_id = ${A.id} AND status = 'pending'`

let seq = 0
const url = (name: string) => `https://receiver-${name}-${++seq}.example.test/hook`
const hookIds: string[] = []
async function hook(u: string, eventFilter?: string[]): Promise<string> {
  const { id } = await createWebhook(db, { tenantId: A.id, plan: 'business', userId: 'dev-user', url: u, eventFilter: eventFilter ?? null })
  hookIds.push(id)
  return id
}
async function emitEvent(type: 'member.added' | 'member.removed' = 'member.added'): Promise<string> {
  const id = await db.tx((tx) => enqueueWebhookOutbox(tx, { tenantId: A.id, eventType: type, payload: type === 'member.added' ? { targetSub: 'user:x', role: 'member', via: 'invite' } : { targetSub: 'user:x', actorId: 'dev-user' } } as never))
  return id!
}
const deliveries = (hookId: string) => admin<{ id: string; event_id: string; attempts: number; status: string; last_status: string | null; claimed_at: Date | null; next_ms: string; first_ms: string | null }[]>`
  SELECT id, event_id, attempts, status, last_status, claimed_at, extract(epoch from next_attempt_at) * 1000 AS next_ms, extract(epoch from first_attempt_at) * 1000 AS first_ms
    FROM webhook_deliveries WHERE webhook_id = ${hookId} ORDER BY created_at, id`
const hookRow = async (id: string) => (await admin<{ active: boolean; failure_count: number; disabled_reason: string | null; disabled_at: Date | null; last_success_at: Date | null; last_failure_at: Date | null; last_failure: string | null }[]>`
  SELECT active, failure_count, disabled_reason, disabled_at, last_success_at, last_failure_at, last_failure FROM webhooks WHERE id = ${id}`)[0]!
const adminMail = (tenantId: string) => admin<{ member_sub: string; notification_id: string | null }[]>`
  SELECT member_sub, notification_id FROM email_outbox WHERE tenant_id = ${tenantId} AND class = ${WEBHOOK_DISABLED_ADMIN_CLASS} ORDER BY member_sub`

const H = (t: PrivateTenant) => t.H
const patch = (t: PrivateTenant, id: string, body: unknown, headers: Record<string, string> = H(t)) =>
  app.inject({ method: 'PATCH', url: `/webhooks/${id}`, headers, payload: body as never })

beforeAll(async () => {
  // Stub entitlements: the `community` plan has no webhooks (the default resolver has no plan table).
  registerEntitlementsResolver((plan) => (plan === 'community' ? { ...UNLIMITED, webhooks: false } : UNLIMITED))
  A = await privateTenant(admin, 'twhdeliv')
  B = await privateTenant(admin, 'twhdelivb', { plan: 'community' })
  tenantA = (await new TenantRegistry(pool).findBySlug('twhdeliv'))!
  db = await acquireTenantDb(tenantA)
  // Two more admins, one deactivated admin and one plain member: the mail goes to the first two only.
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES
    (${A.id}, 'whdeliv-adm2', 'adm2@twhdeliv.test', 'admin'), (${A.id}, 'whdeliv-mem', 'mem@twhdeliv.test', 'member')
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = EXCLUDED.role, deactivated_at = NULL`
  await admin`INSERT INTO members (tenant_id, sub, email, role, deactivated_at) VALUES (${A.id}, 'whdeliv-adm3', 'adm3@twhdeliv.test', 'admin', now())
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin', deactivated_at = now()`
  await ensureMembers(A.id, ['whdeliv-mem'])
  memberCookie = `${SESSION_COOKIE}=${await createSession(valkey, { tenantId: A.id, sub: 'whdeliv-mem', role: 'member' })}`
  app = await buildApp()
  await app.ready()
  // After buildApp, which may register its own sink, and the last registration wins.
  registerAuditSink(async (_sql, _tenant, core) => { auditCalls.push({ action: core.action, actor: core.actor, target: core.target, changes: core.changes }); return null })
}, 60_000)

afterAll(async () => {
  resetEntitlementsResolver()
  await app.close()
  await db.release()
  await A.dispose()
  await B.dispose()
  await valkey.quit()
  await admin.end()
  await pool.end()
}, 60_000)

beforeEach(async () => {
  calls = []
  answers = {}
  auditCalls.length = 0
  clock = new Date('2026-12-11T00:00:00.000Z')
  await admin`DELETE FROM webhook_deliveries WHERE tenant_id IN (${A.id}, ${B.id})`
  await admin`DELETE FROM webhook_outbox WHERE tenant_id IN (${A.id}, ${B.id})`
  await admin`DELETE FROM email_outbox WHERE tenant_id IN (${A.id}, ${B.id})`
  await admin`DELETE FROM webhooks WHERE tenant_id IN (${A.id}, ${B.id})`
})

describe('a receiver can verify the headers it is sent', () => {
  it('sends all six headers, signs this attempt, and delivery id equals body id', async () => {
    const u = url('headers')
    const id = await hook(u)
    const eventId = await emitEvent()
    await drain()
    expect(calls).toHaveLength(1)
    const c = calls[0]!
    // exactly the constant, nothing missing and nothing extra besides the two generic headers
    expect(Object.keys(c.headers).sort()).toEqual([...Object.values(WEBHOOK_HEADERS), 'Content-Type', 'User-Agent'].sort())
    expect(c.headers['Content-Type']).toBe('application/json')
    expect(c.headers['User-Agent']).toBe(WEBHOOK_USER_AGENT)
    const body = JSON.parse(c.body) as { id: string; type: string }
    expect(c.headers[WEBHOOK_HEADERS.delivery]).toBe(eventId)
    expect(body.id).toBe(eventId)
    expect(c.headers[WEBHOOK_HEADERS.event]).toBe('member.added')
    expect(body.type).toBe('member.added')
    // the receiver recomputes the signature from the raw bytes and the timestamp header
    const [{ secret_enc }] = await admin<[{ secret_enc: string }]>`SELECT secret_enc FROM webhooks WHERE id = ${id}`
    const ts = c.headers[WEBHOOK_HEADERS.timestamp]!
    const expected = `sha256=${createHmac('sha256', decryptSecret(secret_enc)).update(`${ts}.${c.body}`).digest('hex')}`
    expect(c.headers[WEBHOOK_HEADERS.signature]).toBe(expected)
    expect(Number(ts)).toBe(Math.floor(clock.getTime() / 1000))
  })

  it('the delivery id is stable across retries and endpoints, and the timestamp is fresh', async () => {
    const u1 = url('stable-a'), u2 = url('stable-b')
    answers = { [u1]: 500, [u2]: 500 }
    const h1 = await hook(u1)
    await hook(u2)
    const eventId = await emitEvent()
    await drain()
    for (let i = 0; i < 2; i++) { advance(60_000 * 6); await makeDue(); await drain() }
    expect(callsTo(u1)).toHaveLength(3)
    expect(callsTo(u2)).toHaveLength(3)
    expect(new Set(calls.map((c) => c.headers[WEBHOOK_HEADERS.delivery]))).toEqual(new Set([eventId]))
    expect(new Set(calls.map((c) => JSON.parse(c.body).id as string))).toEqual(new Set([eventId]))
    const stamps = callsTo(u1).map((c) => c.headers[WEBHOOK_HEADERS.timestamp])
    expect(new Set(stamps).size, 'a new timestamp per attempt').toBe(3)
    // and every retry still verifies with its timestamp
    const [{ secret_enc }] = await admin<[{ secret_enc: string }]>`SELECT secret_enc FROM webhooks WHERE id = ${h1}`
    for (const c of callsTo(u1)) {
      const sig = createHmac('sha256', decryptSecret(secret_enc)).update(`${c.headers[WEBHOOK_HEADERS.timestamp]}.${c.body}`).digest('hex')
      expect(c.headers[WEBHOOK_HEADERS.signature]).toBe(`sha256=${sig}`)
    }
  })
})

describe('per-endpoint delivery', () => {
  it('an endpoint that answered 2xx is not sent the event again because another endpoint failed', async () => {
    const good = url('good'), bad = url('bad')
    answers = { [bad]: 500 }
    const g = await hook(good)
    const b = await hook(bad)
    await emitEvent()
    await drain()
    expect(callsTo(good)).toHaveLength(1)
    expect(callsTo(bad)).toHaveLength(1)
    expect(await deliveries(g), 'the delivered one is finished').toHaveLength(0)
    expect((await deliveries(b))[0]).toMatchObject({ status: 'pending', attempts: 1, last_status: '500' })
    // the retry: only the failing endpoint is sent to
    advance(2 * 60_000); await makeDue(); await drain()
    expect(callsTo(good), 'the good endpoint must not be retried').toHaveLength(1)
    expect(callsTo(bad)).toHaveLength(2)
  })

  it('creates one delivery per matching active hook, and a rerun inserts nothing twice', async () => {
    const all = await hook(url('all')), only = await hook(url('only'), ['member.removed']), off = await hook(url('off'))
    await admin`UPDATE webhooks SET active = FALSE WHERE id = ${off}`
    const eventId = await emitEvent('member.added')
    expect(await fanOutWebhookOutbox(fgaClient, { tenantId: A.id })).toBe(1)
    expect(await deliveries(all)).toHaveLength(1)
    expect(await deliveries(only), 'filtered out').toHaveLength(0)
    expect(await deliveries(off), 'inactive').toHaveLength(0)
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM webhook_outbox WHERE id = ${eventId}`
    expect(n, 'event row should be deleted').toBe(0)
    // a crash between the fan-out and the delete would leave the row: put it back with its id and fan out again
    await admin`INSERT INTO webhook_outbox (id, tenant_id, event_type, payload) VALUES (${eventId}, ${A.id}, 'member.added', ${admin.json({ targetSub: 'user:x', role: 'member', via: 'invite' })})`
    await fanOutWebhookOutbox(fgaClient, { tenantId: A.id })
    expect(await deliveries(all), 'UNIQUE (webhook_id, event_id)').toHaveLength(1)
  })

  it('`not-ready` keeps the event\'s own short budget: no delivery row, no counter moves', async () => {
    const id = await hook(url('notready'))
    // a page event whose page#space tuple is not there (and which is not private): the answer is not-ready
    const eventId = await db.tx((tx) => enqueueWebhookOutbox(tx, { tenantId: A.id, eventType: 'page.published', payload: { pageId: 'no-such-page-whdeliv' } }))
    await drain()
    expect(calls).toHaveLength(0)
    expect(await deliveries(id)).toHaveLength(0)
    const [ev] = await admin<{ attempts: number }[]>`SELECT attempts FROM webhook_outbox WHERE id = ${eventId!}`
    expect(ev!.attempts, 'event row should be retried').toBe(1)
    expect(await hookRow(id)).toMatchObject({ failure_count: 0, last_failure: null, active: true })
  })

  it('deleting a hook deletes its deliveries in the same transaction', async () => {
    const u = url('delete')
    answers = { [u]: 500 }
    const id = await hook(u)
    await emitEvent()
    await drain()
    expect(await deliveries(id)).toHaveLength(1)
    expect(await deleteWebhook(db, id)).toBe(true)
    expect(await deliveries(id)).toHaveLength(0)
  })
})

describe('the schedule and giving up', () => {
  it('retry schedule is 1m, 5m, 30m, 2h, 6h, 15h with jitter within 10 %', () => {
    expect([...WEBHOOK_RETRY_DELAYS_MS]).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 54_000_000])
    expect(WEBHOOK_MAX_ATTEMPTS).toBe(7)
    for (let n = 1; n <= 6; n++) {
      const d = WEBHOOK_RETRY_DELAYS_MS[n - 1]!
      expect(webhookRetryDelayMs(n, () => 0.5)).toBe(d)
      expect(webhookRetryDelayMs(n, () => 0)).toBe(Math.round(d * 0.9))
      expect(webhookRetryDelayMs(n, () => 1)).toBe(Math.round(d * 1.1))
    }
  })

  it('failures follow the retry schedule, and the seventh gives up and keeps the row', async () => {
    const u = url('schedule')
    answers = { [u]: 503 }
    const id = await hook(u)
    await emitEvent()
    let jitterSeen = false
    for (let attempt = 1; attempt <= 6; attempt++) {
      await makeDue()
      // a random source that wanders, so the check is a range and not the nominal value
      const r = attempt % 2 === 0 ? 0.05 : 0.95
      await drain({ random: () => r })
      const [d] = await deliveries(id)
      expect(d).toMatchObject({ status: 'pending', attempts: attempt, last_status: '503', claimed_at: null })
      const delay = Number(d!.next_ms) - clock.getTime()
      const nominal = WEBHOOK_RETRY_DELAYS_MS[attempt - 1]!
      expect(delay, `after failure ${attempt}`).toBeGreaterThanOrEqual(nominal * 0.9 - 1)
      expect(delay).toBeLessThanOrEqual(nominal * 1.1 + 1)
      if (Math.abs(delay - nominal) > 1) jitterSeen = true
      advance(delay) // the clock reaches the scheduled time
    }
    expect(jitterSeen, 'jitter source not used').toBe(true)
    await makeDue()
    await drain()
    expect(callsTo(u)).toHaveLength(7)
    const [d] = await deliveries(id)
    expect(d).toMatchObject({ status: 'failed', attempts: 7, last_status: '503' })
    // the first attempt was at the start and the seventh about 23 h 36 min later (nominal delays)
    expect(clock.getTime() - Number(d!.first_ms)).toBeGreaterThan(22 * 3_600_000)
    expect(clock.getTime() - Number(d!.first_ms)).toBeLessThan(26 * 3_600_000)
    // a given-up delivery is never claimed again
    await makeDue()
    await drain()
    expect(callsTo(u)).toHaveLength(7)
  })

  it('the error class, never a message, is what is recorded for a transport failure', async () => {
    const u = url('throws')
    const id = await hook(u)
    await emitEvent()
    const boom: WebhookSend = async () => { throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443 secret-ish detail'), { code: 'ECONNREFUSED' }) }
    await drain({ send: boom })
    expect((await deliveries(id))[0]!.last_status).toBe('ECONNREFUSED')
    expect((await hookRow(id)).last_failure).toBe('ECONNREFUSED')
  })
})

describe('auto-disable after a day of continuous failure', () => {
  /** Walk one delivery to its last attempt: attempts = 6 and the first attempt at `firstAt`. */
  const readyToGiveUp = async (id: string, firstAt: Date) => {
    await admin`UPDATE webhook_deliveries SET attempts = 6, first_attempt_at = ${firstAt.toISOString()} WHERE webhook_id = ${id}`
    await makeDue()
  }

  it('disables the hook after a given-up delivery with no 2xx, mails active admins and audits', async () => {
    const u = url('dying')
    answers = { [u]: 500 }
    const id = await hook(u)
    await emitEvent(); await emitEvent()
    await drain() // two deliveries, attempt 1 each
    await readyToGiveUp(id, new Date(clock.getTime() - 23 * 3_600_000))
    // one more pending delivery that is not yet at its last attempt: it must end canceled when the hook goes off
    await admin`UPDATE webhook_deliveries SET attempts = 2 WHERE id = (SELECT id FROM webhook_deliveries WHERE webhook_id = ${id} ORDER BY id DESC LIMIT 1)`
    await drain()
    const h = await hookRow(id)
    expect(h).toMatchObject({ active: false, disabled_reason: 'failing', last_failure: '500' })
    expect(h.disabled_at).not.toBeNull()
    const ds = await deliveries(id)
    expect(ds.map((d) => d.status).sort()).toEqual(['canceled', 'failed'])
    // one mail per active admin of this tenant, excluding the member, the deactivated admin and tenant B
    const mail = await adminMail(A.id)
    expect(mail.map((m) => m.member_sub).sort()).toEqual(['dev-user', 'whdeliv-adm2'])
    expect(mail.every((m) => m.notification_id === id)).toBe(true)
    expect(await adminMail(B.id)).toHaveLength(0)
    expect(auditCalls).toContainEqual(expect.objectContaining({ action: 'webhook.disabled', actor: 'system', target: `webhook:${id}`, changes: { webhook_disabled_reason: { from: null, to: 'failing' } } }))
    // nothing more is attempted for it, and further failures elsewhere do not mail again
    const attempted = callsTo(u).length
    await makeDue(); await drain()
    expect(callsTo(u), 'a turned-off hook is not attempted again').toHaveLength(attempted)
    expect(await adminMail(A.id)).toHaveLength(2)
  })

  it('disables and mails once when two deliveries give up in the same pass', async () => {
    const u = url('twice')
    answers = { [u]: 500 }
    const id = await hook(u)
    await emitEvent(); await emitEvent()
    await drain()
    await readyToGiveUp(id, new Date(clock.getTime() - 23 * 3_600_000))
    await drain()
    expect(await adminMail(A.id)).toHaveLength(2)
    expect(auditCalls.filter((c) => c.action === 'webhook.disabled')).toHaveLength(1)
  })

  it('does not disable a hook with a 2xx since the first attempt', async () => {
    const u = url('flaky')
    answers = { [u]: 500 }
    const id = await hook(u)
    await emitEvent()
    await drain()
    await readyToGiveUp(id, new Date(clock.getTime() - 23 * 3_600_000))
    // the endpoint answered 2xx an hour ago, after that delivery's first attempt
    await admin`UPDATE webhooks SET last_success_at = ${new Date(clock.getTime() - 3_600_000).toISOString()} WHERE id = ${id}`
    await drain()
    expect((await deliveries(id))[0]!.status).toBe('failed')
    expect(await hookRow(id)).toMatchObject({ active: true, disabled_reason: null })
    expect(await adminMail(A.id)).toHaveLength(0)
  })

  it('fifty failed attempts within five minutes do not disable it (no attempt-count rule)', async () => {
    const u = url('burst')
    answers = { [u]: 500 }
    const id = await hook(u)
    for (let i = 0; i < 50; i++) await emitEvent()
    await drain({ batch: 500 })
    for (let i = 0; i < 3 && (await drain({ batch: 500 })) > 0; i++) { advance(60_000); await makeDue() } // a few rounds, minutes of fake time
    expect(callsTo(u).length).toBeGreaterThanOrEqual(50)
    const h = await hookRow(id)
    expect(h.failure_count).toBeGreaterThanOrEqual(50)
    expect(h).toMatchObject({ active: true, disabled_reason: null })
    expect(await adminMail(A.id)).toHaveLength(0)
  })

  it('the mail names endpoint and last error in the recipient\'s language (all 12)', async () => {
    const u = url('mailbody')
    answers = { [u]: 502 }
    const id = await hook(u)
    await emitEvent()
    await drain()
    await readyToGiveUp(id, new Date(clock.getTime() - 23 * 3_600_000))
    await drain()
    const [row] = await admin<{ id: string; tenant_id: string; member_sub: string; class: string; notification_id: string | null; fold_key: string | null; attempts: number; to_address: null; device_label: null; created_at: Date }[]>`
      SELECT * FROM email_outbox WHERE tenant_id = ${A.id} AND class = ${WEBHOOK_DISABLED_ADMIN_CLASS} LIMIT 1`
    const branding = { productName: 'Wikistead', displayName: null, logoUrl: null, whitelabel: false }
    const texts = new Set<string>()
    for (const locale of LANGS) {
      const built = await buildWebhookDisabledAdminEmail([row!], { tenantId: A.id, baseUrl: 'https://twhdeliv.example.test', branding, locale })
      expect(built.kind).toBe('send')
      const msg = (built as { message: { subject: string; text: string; html: string } }).message
      expect(msg.text, locale).toContain(u)
      expect(msg.text, locale).toContain('502')
      expect(msg.text, locale).toContain('https://twhdeliv.example.test/admin/webhooks')
      expect(msg.html, locale).toContain(u)
      texts.add(msg.subject)
    }
    expect(texts.size, 'twelve different subjects').toBe(12)
    const ja = (await buildWebhookDisabledAdminEmail([row!], { tenantId: A.id, baseUrl: null, branding, locale: 'ja' })) as { message: { text: string } }
    expect(ja.message.text).toContain('停止しました')
    // a webhook turned back on before the mail goes out has nothing left to say
    await admin`UPDATE webhooks SET active = TRUE WHERE id = ${id}`
    expect((await buildWebhookDisabledAdminEmail([row!], { tenantId: A.id, baseUrl: null, branding, locale: 'en' })).kind).toBe('skip')
  })
})

describe('the stop switch', () => {
  it('stop cancels pending deliveries and resume delivers only new events', async () => {
    const ua = url('sw-a'), ub = url('sw-b')
    answers = { [ua]: 500, [ub]: 500 }
    const a = await hook(ua), b = await hook(ub)
    const e1 = await emitEvent()
    await drain() // both fail once, both pending
    expect(await deliveries(a)).toHaveLength(1)
    // a failure count to see reset
    expect((await hookRow(a)).failure_count).toBe(1)

    const stopped = await patch(A, a, { active: false })
    expect(stopped.statusCode, stopped.body).toBe(200)
    expect(stopped.json()).toMatchObject({ id: a, active: false, disabledReason: 'manual' })
    expect(stopped.json().disabledAt).toBeTruthy()
    expect((await deliveries(a))[0]!.status, 'canceled').toBe('canceled')
    expect((await deliveries(b))[0]!.status, 'the other hook is untouched').toBe('pending')
    expect(auditCalls).toContainEqual(expect.objectContaining({ action: 'webhook.disabled', target: `webhook:${a}`, changes: { webhook_disabled_reason: { from: null, to: 'manual' } } }))

    // an event during the stop
    const e2 = await emitEvent()
    advance(60_000); await makeDue(); await drain()
    expect(callsTo(ua), 'nothing for the stopped hook').toHaveLength(1)
    expect(callsTo(ub).map((c) => c.headers[WEBHOOK_HEADERS.delivery])).toEqual(expect.arrayContaining([e1, e2]))
    expect(await deliveries(a)).toHaveLength(1) // only the canceled one, since e2 was never fanned out to it

    // resume: counters reset, reason cleared, and only the next event is delivered
    answers = { [ua]: 200, [ub]: 500 }
    const resumed = await patch(A, a, { active: true })
    expect(resumed.statusCode, resumed.body).toBe(200)
    expect(resumed.json()).toMatchObject({ id: a, active: true, failureCount: 0, disabledReason: null, disabledAt: null })
    expect(auditCalls).toContainEqual(expect.objectContaining({ action: 'webhook.enabled', target: `webhook:${a}` }))
    expect(callsTo(ua)).toHaveLength(1) // resume replays nothing
    const e3 = await emitEvent()
    advance(60_000); await makeDue(); await drain()
    expect(callsTo(ua).map((c) => c.headers[WEBHOOK_HEADERS.delivery])).toEqual([e1, e3])
    expect(callsTo(ua).map((c) => c.headers[WEBHOOK_HEADERS.delivery])).not.toContain(e2)
  })

  it('ignores the result of an attempt in flight when the hook is stopped', async () => {
    const u = url('inflight')
    const id = await hook(u)
    await emitEvent()
    const stopMidFlight: WebhookSend = async () => {
      const r = await patch(A, id, { active: false })
      expect(r.statusCode).toBe(200)
      return { status: 500 }
    }
    await drain({ send: stopMidFlight })
    expect((await deliveries(id))[0]).toMatchObject({ status: 'canceled', attempts: 0 })
    expect(await hookRow(id)).toMatchObject({ active: false, failure_count: 0, disabled_reason: 'manual' })
  })

  it('stopping an already-off hook keeps the reason it was turned off for', async () => {
    const id = await hook(url('keep'))
    await admin`UPDATE webhooks SET active = FALSE, disabled_reason = 'failing', disabled_at = now() WHERE id = ${id}`
    const r = await patch(A, id, { active: false })
    expect(r.statusCode).toBe(200)
    expect(r.json().disabledReason).toBe('failing')
  })
})

describe('authorization and validation (security-critical)', () => {
  it('a non-admin member is refused (403) and nothing changes', async () => {
    const id = await hook(url('authz-member'))
    const r = await patch(A, id, { active: false }, { host: A.H.host, cookie: memberCookie, 'content-type': 'application/json' })
    expect(r.statusCode).toBe(403)
    expect((await hookRow(id)).active).toBe(true)
  })

  it('an unauthenticated caller is refused (401) and nothing changes', async () => {
    const id = await hook(url('authz-anon'))
    const r = await patch(A, id, { active: false }, { host: A.H.host, 'content-type': 'application/json' })
    expect(r.statusCode).toBe(401)
    expect((await hookRow(id)).active).toBe(true)
  })

  it('another tenant\'s admin gets 404 toggling it, leaving hook and deliveries alone', async () => {
    const u = url('authz-cross')
    answers = { [u]: 500 }
    const id = await hook(u)
    await emitEvent()
    await drain()
    // dev-user is an admin of B too, but B's host cannot see A's row (RLS), so the id is simply not found
    for (const active of [false, true]) {
      const r = await patch(B, id, { active })
      expect(r.statusCode, `active=${active}`).toBe(404)
    }
    expect(await hookRow(id)).toMatchObject({ active: true, disabled_reason: null, failure_count: 1 })
    expect((await deliveries(id))[0]!.status).toBe('pending')
    // and an unknown id is the same 404
    expect((await patch(A, '00000000-0000-0000-0000-000000000000', { active: false })).statusCode).toBe(404)
  })

  it('turning a hook on needs the webhooks entitlement (402), and turning it off never does', async () => {
    const [{ id }] = await admin<[{ id: string }]>`
      INSERT INTO webhooks (tenant_id, url, secret_enc, created_by, active, disabled_reason, disabled_at) VALUES (${B.id}, 'https://b.example.test/h', 'x', 'user:dev-user', FALSE, 'manual', now()) RETURNING id`
    const r = await patch(B, id, { active: true })
    expect(r.statusCode, r.body).toBe(402)
    expect(r.json().code).toBe('webhooks_not_entitled') // the admin tab says "not in your plan"
    expect((await hookRow(id)).active).toBe(false)
    await admin`UPDATE webhooks SET active = TRUE WHERE id = ${id}`
    expect((await patch(B, id, { active: false })).statusCode).toBe(200)
  })

  it('anything but exactly { "active": boolean } is a 400 and changes nothing', async () => {
    const id = await hook(url('validation'))
    for (const body of [{ active: 'no' }, { active: 1 }, {}, { active: true, url: 'https://evil.example.test' }, { url: 'https://evil.example.test' }, [true], 'active']) {
      const r = await patch(A, id, body)
      expect(r.statusCode, JSON.stringify(body)).toBe(400)
    }
    expect(await hookRow(id)).toMatchObject({ active: true })
  })

  it('the list shows why a hook is off and what its last attempts did, never a secret', async () => {
    const u = url('list')
    answers = { [u]: 500 }
    const id = await hook(u)
    await emitEvent()
    await drain()
    await patch(A, id, { active: false })
    const r = await app.inject({ method: 'GET', url: '/webhooks', headers: H(A) })
    const w = (r.json().webhooks as { id: string }[]).find((x) => x.id === id) as Record<string, unknown>
    expect(w).toMatchObject({ active: false, disabledReason: 'manual', lastFailure: '500', failureCount: 1 })
    expect(w.lastFailureAt).toBeTruthy()
    expect(Object.keys(w)).not.toContain('secret')
    expect(Object.keys(w)).not.toContain('secretEnc')
  })
})

describe('migration', () => {
  it('backfill marks reasonless inactive hooks as failing, leaving others alone', async () => {
    const sql = readFileSync(resolve(import.meta.dirname, '../../../../infra/db/migrations/172_webhook_deliveries.sql'), 'utf8')
    const backfill = sql.split('\n').filter((l) => !l.startsWith('--')).join('\n').match(/UPDATE webhooks[^;]*;/)![0]
    const [off] = await admin<{ id: string }[]>`INSERT INTO webhooks (tenant_id, url, secret_enc, created_by, active, failure_count) VALUES (${A.id}, 'https://m1.example.test/h', 'x', 'u', FALSE, 10) RETURNING id`
    const [on] = await admin<{ id: string }[]>`INSERT INTO webhooks (tenant_id, url, secret_enc, created_by, active) VALUES (${A.id}, 'https://m2.example.test/h', 'x', 'u', TRUE) RETURNING id`
    await admin.unsafe(backfill)
    expect(await hookRow(off!.id)).toMatchObject({ active: false, disabled_reason: 'failing', failure_count: 10 })
    expect((await hookRow(off!.id)).disabled_at).not.toBeNull()
    expect(await hookRow(on!.id)).toMatchObject({ active: true, disabled_reason: null, disabled_at: null })
  })

  it('an event row in flight at deploy is fanned out once and keeps its id as the delivery id', async () => {
    const u = url('inflight-deploy')
    await hook(u)
    const [{ id: eventId }] = await admin<[{ id: string }]>`
      INSERT INTO webhook_outbox (tenant_id, event_type, payload, attempts) VALUES (${A.id}, 'member.added', ${admin.json({ targetSub: 'user:x', role: 'member', via: 'invite' })}, 3) RETURNING id`
    await drain()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.headers[WEBHOOK_HEADERS.delivery]).toBe(eventId)
    expect(JSON.parse(calls[0]!.body).id).toBe(eventId)
  })
})

describe('drain scoping', () => {
  it('draining one tenant claims nothing of another', async () => {
    await admin`INSERT INTO webhook_deliveries (tenant_id, webhook_id, event_id, event_type, payload) VALUES (${B.id}, 'hook-b', 'ev-b', 'member.added', ${admin.json({})})`
    expect(await drainWebhookDeliveries({ tenantId: A.id, send, now })).toBe(0)
    expect(calls).toHaveLength(0)
  })
})
