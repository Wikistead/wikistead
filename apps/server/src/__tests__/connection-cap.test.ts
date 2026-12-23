// A tenant holds at most MAX_OIDC_CONNECTIONS sign-in connections (409 beyond that), and the sign-in
// screen shows all of them. The list does not page because reordering saves the full id list.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { MAX_OIDC_CONNECTIONS } from '../routes/admin-connections.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// A private tenant: filling the table to the cap would disturb other tests on the shared tenant.
const TENANT_ID = 'tenant_conn_cap'
const SLUG = 'conncap'
const H = { host: `${SLUG}.localhost`, authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance

/** Inserts one enabled connection row directly. */
async function seedConnection(n: number): Promise<void> {
  await admin`
    INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, sort)
    VALUES (${randomUUID()}, ${TENANT_ID}, ${`https://idp${n}.example`}, ${`client-${n}`},
            'https://app.example/auth/callback', TRUE, ${n})`
}

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${TENANT_ID}, ${SLUG}, 'business')
              ON CONFLICT (id) DO UPDATE SET slug = ${SLUG}, plan = 'business'`
  for (const t of [
    { user: 'user:dev-user', relation: 'admin', object: `tenant:${TENANT_ID}` },
    { user: 'user:dev-user', relation: 'member', object: `tenant:${TENANT_ID}` },
  ]) await writeTuples(fgaClient, [t]).catch(() => {})
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${TENANT_ID}`
  app = await buildApp(); await app.ready()
}, 120_000)

afterAll(async () => {
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${TENANT_ID}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT_ID}`.catch(() => {})
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

const createOne = () =>
  app.inject({
    method: 'POST', url: '/admin/connections', headers: H,
    payload: JSON.stringify({
      issuer: 'https://one-more.example', clientId: 'overflow', redirectUri: 'https://app.example/auth/callback',
      label: 'One More',
    }),
  })

describe('the connection cap', () => {
  it('creates a connection below the cap', async () => {
    for (let n = 0; n < MAX_OIDC_CONNECTIONS - 1; n++) await seedConnection(n)
    const res = await createOne()
    expect(res.statusCode, res.body).toBe(201)
  }, 120_000)

  it(`refuses connection ${MAX_OIDC_CONNECTIONS + 1} with its own code and writes nothing`, async () => {
    // The previous test filled the last slot.
    const [{ n }] = await admin<[{ n: number }]>`
      SELECT COUNT(*)::int AS n FROM tenant_oidc WHERE tenant_id = ${TENANT_ID}`
    expect(n, 'the fixture is at the cap').toBe(MAX_OIDC_CONNECTIONS)

    const res = await createOne()
    expect(res.statusCode, res.body).toBe(409)
    // The code is what the client maps; the message text may change.
    expect(res.json<{ code: string }>().code).toBe('connection_limit_reached')

    const [{ after }] = await admin<[{ after: number }]>`
      SELECT COUNT(*)::int AS after FROM tenant_oidc WHERE tenant_id = ${TENANT_ID}`
    expect(after, 'the refused connection left no row').toBe(MAX_OIDC_CONNECTIONS)
  }, 120_000)

  it('shows every connection on the sign-in screen at the cap', async () => {
    // The POST above created a disabled connection; enable it so all rows are sign-in buttons.
    await admin`UPDATE tenant_oidc SET enabled = TRUE WHERE tenant_id = ${TENANT_ID} AND enabled = FALSE`
    const res = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: `${SLUG}.localhost` } })
    expect(res.statusCode, res.body).toBe(200)
    const { connections } = res.json<{ connections: { kind: string }[] }>()
    const oidc = connections.filter((c) => c.kind === 'oidc')
    expect(oidc.length, 'a connection that could be created cannot be seen').toBe(MAX_OIDC_CONNECTIONS)
  }, 120_000)

  it('reports the cap to the client', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/login-methods', headers: H })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json<{ oidcConnectionCap: number }>().oidcConnectionCap).toBe(MAX_OIDC_CONNECTIONS)
  }, 120_000)
})
