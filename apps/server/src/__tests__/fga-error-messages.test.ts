import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const SPACE = `fgaerr-space-${STAMP}`
const GRANTEE = `fgaerr-member-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

// OpenFGA error text and relation names from model.fga.
const FGA_WORDS = /FGA API|openfga|tuple to be written|cannot delete a tuple|relation '[^']*' not found|viewer_member|view_base|comment_open|space_creator|manage_connections/i

let app: FastifyInstance

beforeAll(async () => {
  // The route refuses a grantee with no members row.
  await seatMembers(admin, TENANT, [GRANTEE])
  app = await buildApp()
  // Stands in for any route that lets an FGA error escape (for example from a check or read), to
  // exercise the response-boundary redaction. Routes can still be added since ready() is not called.
  app.get('/__fgaerr/boom', async () => {
    throw Object.assign(new Error("FGA API Validation Error: post write : Error relation 'space#viewer_member' not found"), { statusCode: 400 })
  })
  await app.ready()
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'fgaerr') ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, [{ user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` }])
  await ensureMembers(TENANT, [GRANTEE])
}, 180_000)

afterAll(async () => {
  await unseatMembers(admin, TENANT, [GRANTEE])
  await app.close()
  await deleteTuples(fgaClient, memberTuples(TENANT, [GRANTEE])).catch(() => {})
  await admin`DELETE FROM role_assignments WHERE resource_id = ${SPACE}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await admin.end(); await pool.end()
}, 120_000)

const grant = (capability: string) =>
  app.inject({ method: 'POST', url: `/spaces/${SPACE}/access`, headers: H, payload: { grantee: `user:${GRANTEE}`, relation: capability } })
const revoke = (capability: string) =>
  app.inject({ method: 'DELETE', url: `/spaces/${SPACE}/access`, headers: H, payload: { grantee: `user:${GRANTEE}`, relation: capability } })

describe('revoking what is already gone', () => {
  it('revoking after a promotion succeeds', async () => {
    // view, then edit (built-ins are exclusive), then revoke both. The last revoke has nothing to
    // delete.
    expect((await grant('view')).statusCode, 'granted view').toBeLessThan(300)
    expect((await grant('edit')).statusCode, 'promoted to edit').toBeLessThan(300)
    expect((await revoke('edit')).statusCode, 'took edit away').toBeLessThan(300)
    const last = await revoke('view')
    expect(last.statusCode, `revoking an absent grant: ${last.body}`).toBeLessThan(300)
  }, 120_000)

  it('a repeated revoke also succeeds', async () => {
    const again = await revoke('view')
    expect(again.statusCode, again.body).toBeLessThan(300)
  }, 120_000)
})

describe('OpenFGA error text stays internal', () => {
  it('no response body in that sequence contains it', async () => {
    // Capture every body, since a 2xx could still embed the text.
    const bodies: string[] = []
    for (const step of [() => grant('view'), () => grant('edit'), () => revoke('edit'), () => revoke('view'), () => revoke('view')]) {
      bodies.push((await step()).body)
    }
    for (const body of bodies) expect(body, `response contains OpenFGA text:  ${body}`).not.toMatch(FGA_WORDS)
  }, 120_000)

  it('a rejected tuple write is translated', async () => {
    // An impossible grantee type is rejected by the store.
    const res = await app.inject({
      method: 'POST', url: `/spaces/${SPACE}/access`, headers: H,
      payload: { grantee: `group:${STAMP}#member`, relation: 'view' },
    })
    expect(res.body, `error forwarded verbatim:  ${res.body}`).not.toMatch(FGA_WORDS)
  }, 120_000)

  it('redacts an FGA error escaping any route', async () => {
    const res = await app.inject({ method: 'GET', url: '/__fgaerr/boom', headers: H })
    expect(res.body, `OpenFGA text reached the client:  ${res.body}`).not.toMatch(FGA_WORDS)
    // The caller still gets a failure code.
    expect(res.statusCode).toBeGreaterThanOrEqual(500)
    expect((res.json() as { code?: string }).code).toBe('authz_store_error')
  }, 120_000)
})
