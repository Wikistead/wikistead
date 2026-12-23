// Uses its own tenant so other frozen members do not count.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { registerEmailBuilder, drainEmailOutbox, enqueueEmailOutbox } from '../email/outbox.js'
import { SEAT_OVERAGE_FROZEN_MEMBER_CLASS, SEAT_OVERAGE_FROZEN_ADMIN_CLASS } from '../email/seat-overage-classes.js'
import type { EmailMessage } from '@wikistead/hooks'
import { registerEmailDriver, registerEmailDriverResolver } from '@wikistead/hooks'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const ADMIN_SUB = `seatmail-admin-${STAMP}`
const FROZEN = `seatmail-frozen-${STAMP}`
const CONTROL_CLASS = `seatmail-control-${STAMP}`
let TENANT = ''

let sent: EmailMessage[] = []
const logs: string[] = []
const fallback = { send: async (m: EmailMessage) => { sent.push(m) } }
const drain = () => drainEmailOutbox({ fallback, log: (m) => logs.push(m), batch: 50 })
const queued = async () => (await admin<{ id: string }[]>`SELECT id FROM email_outbox WHERE tenant_id = ${TENANT}`).length
const freeze = () => admin`UPDATE members SET deactivated_at = now(), deactivation_reason = 'downgrade_freeze' WHERE tenant_id = ${TENANT} AND sub = ${FROZEN}`
const restore = () => admin`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL WHERE tenant_id = ${TENANT} AND sub = ${FROZEN}`

beforeAll(async () => {
  await import('../email/seat-overage-member-builder.js')
  await import('../email/seat-overage-admin-builder.js')
  registerEmailBuilder(CONTROL_CLASS, async () => ({ kind: 'send', message: { subject: 'control', text: 't', html: '<p>t</p>' } }))
  const { tenantId } = await provisionTenant(fgaClient, { slug: `seatmail-${STAMP}`, plan: 'pro', admin: { sub: ADMIN_SUB } })
  TENANT = tenantId
  await admin`UPDATE members SET email = ${`${ADMIN_SUB}@x.test`} WHERE tenant_id = ${TENANT} AND sub = ${ADMIN_SUB}`
  await admin`INSERT INTO members (tenant_id, sub, role, email) VALUES (${TENANT}, ${FROZEN}, 'member', ${`${FROZEN}@x.test`})`
}, 60_000)
afterAll(async () => {
  await admin`DELETE FROM email_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await admin.end(); await pool.end()
}, 60_000)
beforeEach(async () => {
  sent = []; logs.length = 0
  await admin`DELETE FROM email_outbox WHERE tenant_id = ${TENANT}`
  await restore()
  registerEmailDriverResolver(() => null)
  // @ts-expect-error deliberate reset of the boot-time slot
  registerEmailDriver(null)
})

describe('frozen member notice', () => {
  it('sends SEAT_OVERAGE_FROZEN_MEMBER_CLASS to a deactivated member', async () => {
    await freeze()
    await enqueueEmailOutbox([{ tenantId: TENANT, memberSub: FROZEN, class: SEAT_OVERAGE_FROZEN_MEMBER_CLASS }])
    await drain()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe(`${FROZEN}@x.test`)
    expect(sent[0]!.subject.toLowerCase()).toContain('suspended')
    expect(await queued()).toBe(0)
  }, 60_000)

  it('drops other classes to the same deactivated member', async () => {
    await freeze()
    await enqueueEmailOutbox([{ tenantId: TENANT, memberSub: FROZEN, class: CONTROL_CLASS }])
    await drain()
    expect(sent).toHaveLength(0)
    expect(logs.some((l) => l.includes('member deactivated'))).toBe(true)
    expect(await queued()).toBe(0)
  }, 60_000)
})

describe('send-time check', () => {
  it('skips the member notice once the member is active again', async () => {
    await freeze()
    await enqueueEmailOutbox([{ tenantId: TENANT, memberSub: FROZEN, class: SEAT_OVERAGE_FROZEN_MEMBER_CLASS }])
    await restore() // seats were added between enqueue and drain
    await drain()
    expect(sent).toHaveLength(0)
    expect(logs.some((l) => l.includes('builder skip: restored'))).toBe(true)
    expect(await queued()).toBe(0)
  }, 60_000)

  it('sends the admin notice only while someone is frozen', async () => {
    await freeze()
    await enqueueEmailOutbox([{ tenantId: TENANT, memberSub: ADMIN_SUB, class: SEAT_OVERAGE_FROZEN_ADMIN_CLASS }])
    await drain()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe(`${ADMIN_SUB}@x.test`)
    expect(sent[0]!.subject.toLowerCase()).toContain('suspended')

    sent = []
    await restore()
    await enqueueEmailOutbox([{ tenantId: TENANT, memberSub: ADMIN_SUB, class: SEAT_OVERAGE_FROZEN_ADMIN_CLASS }])
    await drain()
    expect(sent).toHaveLength(0)
  }, 60_000)
})

describe('enqueueEmailOutbox joins the caller\'s transaction', () => {
  it('leaves no row when the transaction rolls back', async () => {
    await expect(admin.begin(async (tx) => {
      await enqueueEmailOutbox([{ tenantId: TENANT, memberSub: FROZEN, class: SEAT_OVERAGE_FROZEN_MEMBER_CLASS }], tx as unknown as postgres.Sql)
      throw new Error('roll back')
    })).rejects.toThrow('roll back')
    expect(await queued()).toBe(0)
  })
})
