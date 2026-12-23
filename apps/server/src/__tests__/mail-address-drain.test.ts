import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { enqueueEmailOutbox, registerEmailBuilder, drainEmailOutbox } from '../email/outbox.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const SUB = `maildrain-m-${STAMP}`
const CLASS = `maildrain-c-${STAMP}`
const noop = { send: async () => {} }

// An always-skipping builder keeps delivery classes out of this test.
registerEmailBuilder(CLASS, async () => ({ kind: 'skip', reason: 'this test does not send mail' }))

let savedBase: string | undefined
let savedTemplate: string | undefined
let slug = ''

beforeAll(async () => {
  savedBase = process.env.WKS_PUBLIC_BASE_URL
  savedTemplate = process.env.WKS_TENANT_URL_TEMPLATE
  delete process.env.WKS_PUBLIC_BASE_URL // no address can be composed
  // Also clear the tenant URL template, or the environment could still compose an address.
  delete process.env.WKS_TENANT_URL_TEMPLATE
  await admin`INSERT INTO members (tenant_id, sub, display_name, email) VALUES (${T}, ${SUB}, ${SUB}, ${`${SUB}@t.test`})`
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${T}`.catch(() => {})
  slug = (await admin<{ slug: string }[]>`SELECT slug FROM tenants WHERE id = ${T}`)[0]!.slug
})

afterAll(async () => {
  if (savedBase === undefined) delete process.env.WKS_PUBLIC_BASE_URL
  else process.env.WKS_PUBLIC_BASE_URL = savedBase
  if (savedTemplate === undefined) delete process.env.WKS_TENANT_URL_TEMPLATE
  else process.env.WKS_TENANT_URL_TEMPLATE = savedTemplate
  await admin`DELETE FROM email_outbox WHERE tenant_id = ${T} AND member_sub = ${SUB}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${SUB}`.catch(() => {})
  await admin.end()
  await pool.end()
})

describe('the drain explains the address once', () => {
  it('three unaddressable messages produce one explanation, and it names the step', async () => {
    // The drain claims every pending row, so consume other tests' leftovers first.
    await drainEmailOutbox({ fallback: noop, batch: 500 })
    await enqueueEmailOutbox([1, 2, 3].map(() => ({ tenantId: T, memberSub: SUB, class: CLASS })))
    const lines: string[] = []
    const handled = await drainEmailOutbox({ fallback: noop, log: (m) => lines.push(m), batch: 50 })
    expect(handled, 'the drain did not reach these rows').toBe(3)

    const addressing = lines.filter((l) => l.includes('has no address for links'))
    expect(addressing.length, `the explanation repeated per message:\n${lines.join('\n')}`).toBe(1)
    expect(addressing[0], 'the line does not name the step')
      .toContain('no verified custom domain, WKS_TENANT_URL_TEMPLATE is not set, no WKS_PUBLIC_BASE_URL, so no link')
    // The slug is what an operator types. Read it from the row.
    expect(addressing[0], 'the line does not name the workspace').toContain(slug)

    // Each row still gets its own drop line. Only the diagnosis is deduplicated.
    expect(lines.filter((l) => l.startsWith('email outbox drop')).length, 'per-message drops were deduplicated away').toBe(3)
  }, 60_000)
})
