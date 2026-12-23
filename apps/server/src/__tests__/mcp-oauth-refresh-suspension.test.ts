// Member suspension (the path SCIM deprovisioning takes) revokes MCP OAuth refresh tokens, and
// reactivation does not restore them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { mintRefreshFamily } from '../auth/mcp-oauth-refresh.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let app: FastifyInstance
let pt: PrivateTenant

const VICTIM = 'mcp-refresh-suspend-victim'

const suspend = () =>
  app.inject({ method: 'POST', url: `/members/${VICTIM}/suspend`, headers: pt.AUTH })
const reactivate = () =>
  app.inject({ method: 'POST', url: `/members/${VICTIM}/reactivate`, headers: pt.AUTH })

beforeAll(async () => {
  app = await buildApp()
  pt = await privateTenant(admin, 'tmcprefresh')
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${VICTIM}, ${`${VICTIM}@tmcprefresh.test`}, 'member')
              ON CONFLICT (tenant_id, sub) DO UPDATE SET deactivated_at = NULL, deactivation_reason = NULL`
  // suspendMember deletes this tuple, and the FGA delete fails if it does not exist.
  await writeTuples(fgaClient, [{ user: `user:${VICTIM}`, relation: 'member', object: `tenant:${pt.id}` }])
}, 30_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: `user:${VICTIM}`, relation: 'member', object: `tenant:${pt.id}` }]).catch(() => {})
  await pt.dispose()
  await app.close()
  await admin.end()
})

const refreshTokenRow = async () =>
  (await admin<{ revoked_at: Date | null }[]>`
    SELECT revoked_at FROM mcp_oauth_refresh_tokens WHERE tenant_id = ${pt.id} AND sub = ${VICTIM}
    ORDER BY created_at DESC LIMIT 1`)[0]

describe('member suspension revokes MCP OAuth refresh tokens', () => {
  it('suspending a member revokes their refresh token, and reactivation does not restore it', async () => {
    const db = await acquireTenantDb({ id: pt.id, slug: pt.slug, plan: 'business', isolation: 'logical' } as never)
    try {
      await mintRefreshFamily(db, pt.id, 2_592_000, { sub: VICTIM, clientId: 'mcp_x', scopes: ['read', 'write'], groups: [] })
    } finally {
      await db.release()
    }

    const before = await refreshTokenRow()
    expect(before?.revoked_at, 'sanity: the token is live before suspension').toBeNull()

    const susRes = await suspend()
    expect(susRes.statusCode, susRes.body).toBe(200)

    const afterSuspend = await refreshTokenRow()
    expect(afterSuspend?.revoked_at, 'refresh token is marked revoked').not.toBeNull()

    // Reactivation restores membership, but not the refresh token, matching the API-key rule.
    const reactRes = await reactivate()
    expect(reactRes.statusCode, reactRes.body).toBe(200)

    const afterReactivate = await refreshTokenRow()
    expect(afterReactivate?.revoked_at, 'reactivation must not un-revoke the pre-suspension refresh token').not.toBeNull()
  }, 30_000)
})
