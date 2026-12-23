// An MCP access token is only valid with a live connection. Use this for negative cases too, or a made-up
// id gets refused for having no connection, whatever the test meant to check.
import { createHash, randomBytes } from 'node:crypto'
import type { Sql } from 'postgres'
import { mintMcpAccessToken } from '@wikistead/auth'

export interface ConnectionFixture { tenantId: string; sub: string; scopes: string[]; groups?: string[]; clientId?: string }

/** Insert a live refresh family and return its ids. `admin` is the test's own admin pool (bypasses RLS). */
export async function seedMcpConnection(admin: Sql, c: ConnectionFixture): Promise<{ clientId: string; familyId: string; refreshToken: string }> {
  const clientId = c.clientId ?? 'mcp_fixture'
  const familyId = randomBytes(16).toString('hex')
  const refreshToken = `mcpr_${randomBytes(32).toString('base64url')}`
  await admin`
    INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, groups, expires_at)
    VALUES (${c.tenantId}, ${createHash('sha256').update(refreshToken).digest('hex')}, ${familyId}, ${clientId}, ${c.sub},
            ${admin.array(c.scopes)}, ${admin.array(c.groups ?? [])}, now() + interval '30 days')`
  return { clientId, familyId, refreshToken }
}

/** An access token backed by a live connection. */
export async function mintConnectedMcpToken(admin: Sql, c: ConnectionFixture, cfg?: { secret?: string; ttlSeconds?: number }): Promise<string> {
  const { clientId, familyId } = await seedMcpConnection(admin, c)
  return mintMcpAccessToken(
    { secret: cfg?.secret ?? process.env.GUEST_TOKEN_SECRET!, ttlSeconds: cfg?.ttlSeconds ?? 300 },
    { tenantId: c.tenantId, sub: c.sub, scopes: c.scopes, groups: c.groups ?? [], clientId, familyId },
  )
}
