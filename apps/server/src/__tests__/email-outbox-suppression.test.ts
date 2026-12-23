import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { registerEmailBuilder, drainEmailOutbox, enqueueEmailOutbox } from '../email/outbox.js'
import {
  registerEmailDriver, registerEmailDriverResolver, registerEmailSuppressionCheck, resetEmailSuppressionForTests, type EmailMessage,
} from '@wikistead/hooks'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const T = 'tenant_dev'
const SUB = `os-${STAMP}`
const ADDRESS = `${SUB}@suppressed.test`
const CLASS = `os-test-${STAMP}`

let sent: EmailMessage[] = []
const logs: string[] = []
const fallback = { send: async (m: EmailMessage) => { sent.push(m) } }

beforeAll(async () => {
  await adminPool`INSERT INTO members (tenant_id, sub, display_name, email) VALUES (${T}, ${SUB}, 'OS One', ${ADDRESS})`
  registerEmailBuilder(CLASS, async (rows) => ({ kind: 'send', message: { subject: `folded-${rows.length}`, text: 't', html: '<p>t</p>' } }))
}, 60_000)
afterAll(async () => {
  resetEmailSuppressionForTests()
  await adminPool`DELETE FROM email_outbox WHERE member_sub = ${SUB}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE sub = ${SUB}`.catch(() => {})
  await adminPool.end(); await pool.end()
}, 60_000)
beforeEach(async () => {
  sent = []; logs.length = 0
  resetEmailSuppressionForTests()
  registerEmailDriverResolver(() => null)
  // @ts-expect-error deliberate reset of the boot-time slot
  registerEmailDriver(null)
  await adminPool`DELETE FROM email_outbox WHERE member_sub = ${SUB}`
})

const drain = () => drainEmailOutbox({ fallback, log: (m) => logs.push(m), batch: 50 })
const queue = () => adminPool<{ id: string; attempts: number; claimed_at: Date | null }[]>`SELECT id, attempts, claimed_at FROM email_outbox WHERE member_sub = ${SUB}`
const enqueueGroup = (n: number) => enqueueEmailOutbox(Array.from({ length: n }, () => ({ tenantId: T, memberSub: SUB, class: CLASS, foldKey: `fk-${STAMP}` })))

describe('the drain and a suppressed recipient', () => {
  it('drops the whole fold group in one pass, leaving nothing queued or claimed', async () => {
    registerEmailSuppressionCheck(async () => true)
    await enqueueGroup(3)
    await drain()
    expect(sent).toEqual([])
    expect(await queue(), 'every row of the message is gone').toEqual([])
    expect(logs.some((l) => /recipient suppressed/.test(l))).toBe(true)
  }, 60_000)

  it('the log line names the class and row ids, never the address', async () => {
    registerEmailSuppressionCheck(async () => true)
    await enqueueGroup(2)
    await drain()
    expect(logs.join('\n')).not.toContain(ADDRESS)
    expect(logs.join('\n')).not.toContain('suppressed.test')
  }, 60_000)

  it('is not retried, so a second pass finds nothing to do', async () => {
    registerEmailSuppressionCheck(async () => true)
    await enqueueGroup(1)
    await drain()
    logs.length = 0
    await drain()
    expect(logs).toEqual([])
    expect(sent).toEqual([])
  }, 60_000)

  it('a check that fails is retried, never dropped or sent', async () => {
    registerEmailSuppressionCheck(async () => { throw new Error('database unreachable') })
    await enqueueGroup(1)
    await drain()
    const rows = await queue()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.attempts).toBe(1)
    expect(sent).toEqual([])
    expect(logs.join('\n')).not.toMatch(/recipient suppressed/)
  }, 60_000)

  it('an unsuppressed address gets one folded message and the queue empties', async () => {
    registerEmailSuppressionCheck(async () => false)
    await enqueueGroup(3)
    await drain()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toBe('folded-3')
    expect(sent[0]!.to).toBe(ADDRESS)
    expect(await queue()).toEqual([])
  }, 60_000)

  it('with no check registered nothing changes (the default path)', async () => {
    await enqueueGroup(2)
    await drain()
    expect(sent).toHaveLength(1)
    expect(await queue()).toEqual([])
  }, 60_000)
})
