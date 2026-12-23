// The mcp+jwt path refuses a deactivated member explicitly, even if the FGA `tenant#member` tuple is
// still present.
// would disagree.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyRequest } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { authenticateMcpRequest } from '../auth/mcp-request-auth.js'
import { mintConnectedMcpToken } from './helpers/mcp-connection.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let pt: PrivateTenant
let db: TenantDb

beforeAll(async () => {
  pt = await privateTenant(admin, 'tmcpjwt')
  db = await acquireTenantDb(asTenant(pt.id))
}, 120_000)

afterAll(async () => {
  await pt.dispose()
  await db.release()
  await admin.end()
  await pool.end()
}, 60_000)

const mint = (sub: string) =>
  mintConnectedMcpToken(admin, { tenantId: pt.id, sub, scopes: ['read'] })

// authenticateMcpRequest only reads `req.headers.authorization` and `req.db`.
const fakeReq = (bearer: string): FastifyRequest =>
  ({ headers: { authorization: `Bearer ${bearer}` }, db }) as unknown as FastifyRequest

describe('mcp+jwt refuses a deactivated member explicitly', () => {
  it('a live member with a valid token is admitted', async () => {
    const token = await mint('dev-user')
    const principal = await authenticateMcpRequest(fakeReq(token), pt.id)
    expect(principal.sub).toBe('dev-user')
  })

  it('deactivated_at set with the FGA tuple intact is still 401', async () => {
    await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${pt.id} AND sub = 'dev-user'`
    try {
      const token = await mint('dev-user')
      await expect(authenticateMcpRequest(fakeReq(token), pt.id)).rejects.toMatchObject({ statusCode: 401 })
    } finally {
      await admin`UPDATE members SET deactivated_at = NULL WHERE tenant_id = ${pt.id} AND sub = 'dev-user'`
    }
  })

  it('admits the same token again once deactivated_at is cleared', async () => {
    const token = await mint('dev-user')
    const principal = await authenticateMcpRequest(fakeReq(token), pt.id)
    expect(principal.sub).toBe('dev-user')
  })
})
