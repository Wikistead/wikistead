// Account email settings persist through `PATCH /me/settings`. The handler forwards body fields to
// `updateAccountSettings` by hand, and the fields are optional, so a dropped field still type-checks.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let before: { email_immediate: boolean; email_digest: boolean } | undefined

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  ;[before] = await admin<{ email_immediate: boolean; email_digest: boolean }[]>`
    SELECT email_immediate, email_digest FROM members WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`
}, 60_000)

afterAll(async () => {
  if (before) {
    await admin`UPDATE members SET email_immediate = ${before.email_immediate}, email_digest = ${before.email_digest}
      WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`.catch(() => {})
  }
  await app.close(); await admin.end(); await pool.end()
}, 60_000)

const patch = (body: object) => app.inject({ method: 'PATCH', url: '/me/settings', headers: H, payload: body })
const read = async () => (await app.inject({ method: 'GET', url: '/me/settings', headers: H })).json()

describe('the email toggles survive the round trip', () => {
  it('persists turning immediate email off', async () => {
    const res = await patch({ emailImmediate: false })
    expect(res.statusCode).toBeLessThan(300)
    expect((await read()).emailImmediate, 'reads back false').toBe(false)
    const [row] = await admin<{ email_immediate: boolean }[]>`
      SELECT email_immediate FROM members WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`
    expect(row!.email_immediate, 'stored in the column').toBe(false)
  }, 60_000)

  it('persists the digest toggle independently', async () => {
    await patch({ emailDigest: true })
    const after = await read()
    expect(after.emailDigest).toBe(true)
    expect(after.emailImmediate, 'immediate email unchanged').toBe(false)
    await patch({ emailImmediate: true })
    expect(await read()).toMatchObject({ emailImmediate: true, emailDigest: true })
  }, 60_000)

  it('rejects a non-boolean value', async () => {
    const res = await patch({ emailDigest: 'yes' })
    expect(res.statusCode, 'validated through the route').toBe(400)
  }, 60_000)
})
