// A malformed invite email gets 400 before the mail budget is spent. The web form does not run the browser's
// validation, so the server has to check.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { ensurePlatformDoor } from './helpers/invite-door.js'

// Issuing an invite needs a sign-in method for the invitee (otherwise no_way_in).
afterAll(ensurePlatformDoor())

const TENANT = 'tenant_dev'
const ACTOR = 'dev-user'
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
const addrs: string[] = []
const linkTokens: string[] = []
const post = (path: string, body: unknown) => app.inject({ method: 'POST', url: path, headers: H, payload: JSON.stringify(body) })
const invite = (email: string) => post('/members/invites', { email, role: 'member' })

const before = { t: process.env.INVITE_MAIL_TENANT_MAX, a: process.env.INVITE_MAIL_ACTOR_MAX }
const limits = (tenant: number, actor: number) => { process.env.INVITE_MAIL_TENANT_MAX = String(tenant); process.env.INVITE_MAIL_ACTOR_MAX = String(actor) }

beforeAll(async () => {
  app = await buildApp(); await app.ready()
}, 120_000)
afterAll(async () => {
  if (before.t === undefined) delete process.env.INVITE_MAIL_TENANT_MAX; else process.env.INVITE_MAIL_TENANT_MAX = before.t
  if (before.a === undefined) delete process.env.INVITE_MAIL_ACTOR_MAX; else process.env.INVITE_MAIL_ACTOR_MAX = before.a
  const adminPool = (await import('postgres')).default(process.env.DATABASE_ADMIN_URL!)
  for (const a of addrs) await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${a}`.catch(() => {})
  for (const t of linkTokens) {
    const { hashInviteToken } = await import('../auth/invites.js')
    await adminPool`DELETE FROM invites WHERE token_hash = ${hashInviteToken(t)}`.catch(() => {})
  }
  await adminPool.end()
  await app.valkey.del(`invite-mail-rl:tenant:${TENANT}`, `invite-mail-rl:actor:${TENANT}:${ACTOR}`).catch(() => {})
  await app.close()
}, 120_000)
beforeEach(async () => {
  await app.valkey.del(`invite-mail-rl:tenant:${TENANT}`, `invite-mail-rl:actor:${TENANT}:${ACTOR}`)
})

describe('malformed invite emails', () => {
  it('refuses "abc" with a 400 code and leaves the budget untouched', async () => {
    limits(1, 1) // one unit of budget, so a spent unit would make the next request 429
    const bad = await invite('abc')
    expect(bad.statusCode).toBe(400)
    expect((bad.json() as { code: string }).code).toBe('invite_email_invalid')

    const good = `invite-email-format-${Date.now().toString(36)}@e2e.test`
    addrs.push(good)
    const ok = await invite(good)
    expect(ok.statusCode, 'the budget was not spent').toBe(201)
  }, 60_000)

  it('a domain with no dot is refused the same way', async () => {
    const res = await invite('someone@localhost')
    expect(res.statusCode).toBe(400)
    expect((res.json() as { code: string }).code).toBe('invite_email_invalid')
  }, 60_000)

  it('whitespace in the address is refused', async () => {
    const res = await invite('some one@example.com')
    expect(res.statusCode).toBe(400)
    expect((res.json() as { code: string }).code).toBe('invite_email_invalid')
  }, 60_000)

  it('an invite without an address is unaffected', async () => {
    const res = await post('/members/invites', { role: 'member' })
    expect(res.statusCode).toBe(201)
    const url = (res.json() as { inviteUrl: string | null }).inviteUrl
    if (url) linkTokens.push(new URL(url).searchParams.get('token')!)
  }, 60_000)

  it('a well-formed address creates the invite', async () => {
    const good = `invite-email-format-ok-${Date.now().toString(36)}@e2e.test`
    addrs.push(good)
    const res = await invite(good)
    expect(res.statusCode).toBe(201)
  }, 60_000)
})
