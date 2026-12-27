// With no mail transport, nothing is reported or recorded as sent, no mail budget is spent, and the UI is
// told so. The transport is the shipped no-op driver.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { registerEmailDriver } from '@wikistead/hooks'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { NoopEmailDriver } from '../email/index.js'
import { ensurePlatformDoor } from './helpers/invite-door.js'

afterAll(ensurePlatformDoor())

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const addr = (n: string) => `mailoff-${n}-${STAMP}@e2e.test`
const stamped = async (email: string) => (await adminPool<{ last_emailed_at: Date | null }[]>`
  SELECT last_emailed_at FROM invites WHERE tenant_id = ${TENANT} AND email = ${email}`)[0]!.last_emailed_at

let app: FastifyInstance
const post = (url: string, body: unknown) => app.inject({ method: 'POST', url, headers: H, payload: JSON.stringify(body) })
const get = (url: string) => app.inject({ method: 'GET', url, headers: H })
const savedLimit = process.env.INVITE_MAIL_ACTOR_MAX

beforeAll(async () => {
  registerEmailDriver(new NoopEmailDriver())
  app = await buildApp(); await app.ready()
  await app.valkey.del(`invite-mail-rl:tenant:${TENANT}`, `invite-mail-rl:actor:${TENANT}:dev-user`)
}, 120_000)
afterAll(async () => {
  if (savedLimit === undefined) delete process.env.INVITE_MAIL_ACTOR_MAX; else process.env.INVITE_MAIL_ACTOR_MAX = savedLimit
  await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email LIKE ${`mailoff-%-${STAMP}@e2e.test`}`.catch(() => {})
  await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('with no mail transport', () => {
  it('a new invitation is not reported or stamped as emailed', async () => {
    const res = await post('/members/invites', { email: addr('create'), role: 'member' })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ emailed: false })
    expect((res.json() as { inviteUrl: string }).inviteUrl).toMatch(/\/invite\?token=/)
    expect(await stamped(addr('create'))).toBeNull()
  }, 60_000)

  it('a reissue asking for mail is not reported or stamped either', async () => {
    await post('/members/invites', { email: addr('reissue'), role: 'member' })
    const [row] = await adminPool<{ id: string }[]>`SELECT id FROM invites WHERE tenant_id = ${TENANT} AND email = ${addr('reissue')}`
    const res = await post(`/members/invites/${row!.id}/reissue`, { email: true })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ emailed: false })
    expect(await stamped(addr('reissue'))).toBeNull()
  }, 60_000)

  it('the mail budget is not spent, so no refusal speaks of mail that was never sent', async () => {
    process.env.INVITE_MAIL_ACTOR_MAX = '1'
    for (const n of ['b0', 'b1', 'b2']) expect((await post('/members/invites', { email: addr(n), role: 'member' })).statusCode).toBe(201)
    const [row] = await adminPool<{ id: string }[]>`SELECT id FROM invites WHERE tenant_id = ${TENANT} AND email = ${addr('b0')}`
    expect((await post(`/members/invites/${row!.id}/reissue`, { email: true })).statusCode).toBe(200)
  }, 60_000)

  it('tells the signed-in UI and the sign-in screen', async () => {
    expect((await get('/entitlements')).json()).toMatchObject({ mailDelivery: false })
    expect((await get('/auth/login-options')).json()).toMatchObject({ mail: false })
  })
})

describe('with a mail transport', () => {
  beforeAll(() => { registerEmailDriver({ send: async () => {} }) })
  it('says mail is delivered, and the sign-in options carry no mail field', async () => {
    expect((await get('/entitlements')).json()).toMatchObject({ mailDelivery: true })
    expect((await get('/auth/login-options')).json()).not.toHaveProperty('mail')
  })
})
