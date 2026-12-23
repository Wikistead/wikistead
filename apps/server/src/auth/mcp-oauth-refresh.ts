import { createHash, randomBytes } from 'node:crypto'
import type { Sql } from 'postgres'
import type { TenantDb } from '../db/index.js'

// Rotating, family-scoped refresh tokens for the MCP OAuth token endpoint. Stored in Postgres rather than
// Valkey because they must survive restarts for weeks and be revocable by family or by member.
// Format: `mcpr_` + 256 random bits (a typed prefix, like other durable credentials), stored as sha256 hex.

const REFRESH_TOKEN_PREFIX = 'mcpr_'

function mintTokenString(): string {
  return REFRESH_TOKEN_PREFIX + randomBytes(32).toString('base64url')
}
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export interface RefreshBinding {
  sub: string
  clientId: string
  scopes: string[]
  groups: string[]
}

/** Mints a new family after an authorization_code exchange. Returns the plaintext token (only its hash
 * is stored) and the family id, which the accompanying access token must carry. */
export async function mintRefreshFamily(
  db: TenantDb,
  tenantId: string,
  ttlSeconds: number,
  binding: RefreshBinding,
): Promise<{ refreshToken: string; familyId: string }> {
  const token = mintTokenString()
  const familyId = randomBytes(16).toString('hex')
  await db.sql`
    INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, groups, expires_at)
    VALUES (${tenantId}, ${hashToken(token)}, ${familyId}, ${binding.clientId}, ${binding.sub},
            ${db.sql.array(binding.scopes)}, ${db.sql.array(binding.groups)}, now() + ${ttlSeconds} * interval '1 second')`
  return { refreshToken: token, familyId }
}

export type RefreshRedeemResult =
  | { ok: true; refreshToken: string; familyId: string; binding: RefreshBinding }
  | { ok: false; reason: 'invalid_grant' }

/**
 * Redeems a refresh token: single use, rotating, with family-wide reuse detection. The route rejects a
 * missing `clientId` before calling this, so a malformed request never consumes a good token.
 *
 * Runs in one transaction. Under READ COMMITTED a concurrent redemption of the same token blocks on the
 * row lock, then matches zero rows and is treated as reuse, so even a client's own racing retry burns the
 * family. That is intentional.
 */
export async function redeemAndRotate(
  db: TenantDb,
  tenantId: string,
  presented: string,
  clientId: string,
  ttlSeconds: number,
): Promise<RefreshRedeemResult> {
  return db.tx(async (tx) => {
    const hash = hashToken(presented)
    const [claimed] = await tx<{ family_id: string; client_id: string; sub: string; scopes: string[]; groups: string[] }[]>`
      UPDATE mcp_oauth_refresh_tokens SET used_at = now()
      WHERE tenant_id = ${tenantId} AND token_hash = ${hash}
        AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
      RETURNING family_id, client_id, sub, scopes, groups`
    if (!claimed) {
      // Replaying a used token burns its family regardless of expiry, and old rows are retained for this.
      // An unknown token, or one that expired unused, is not a theft signal and burns nothing.
      const [existing] = await tx<{ family_id: string }[]>`
        SELECT family_id FROM mcp_oauth_refresh_tokens
        WHERE tenant_id = ${tenantId} AND token_hash = ${hash} AND used_at IS NOT NULL AND revoked_at IS NULL`
      if (existing) {
        await tx`UPDATE mcp_oauth_refresh_tokens SET revoked_at = now()
                  WHERE tenant_id = ${tenantId} AND family_id = ${existing.family_id} AND revoked_at IS NULL`
      }
      return { ok: false, reason: 'invalid_grant' as const }
    }
    // A live token presented under the wrong client_id is a strong theft signal: burn the family. The
    // presented token is already consumed either way, so a buggy client loses nothing extra.
    if (claimed.client_id !== clientId) {
      await tx`UPDATE mcp_oauth_refresh_tokens SET revoked_at = now()
                WHERE tenant_id = ${tenantId} AND family_id = ${claimed.family_id} AND revoked_at IS NULL`
      return { ok: false, reason: 'invalid_grant' as const }
    }
    // A family with any revoked row is dead. A rotation committing concurrently with a revoke inserts a
    // row the revoke's UPDATE could not see. Without this check a just-disconnected app could refresh.
    const [revoked] = await tx`
      SELECT 1 FROM mcp_oauth_refresh_tokens
      WHERE tenant_id = ${tenantId} AND family_id = ${claimed.family_id} AND revoked_at IS NOT NULL LIMIT 1`
    if (revoked) {
      await tx`UPDATE mcp_oauth_refresh_tokens SET revoked_at = now()
                WHERE tenant_id = ${tenantId} AND family_id = ${claimed.family_id} AND revoked_at IS NULL`
      return { ok: false, reason: 'invalid_grant' as const }
    }
    const nextToken = mintTokenString()
    await tx`INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, groups, expires_at)
              VALUES (${tenantId}, ${hashToken(nextToken)}, ${claimed.family_id}, ${claimed.client_id}, ${claimed.sub},
                      ${tx.array(claimed.scopes)}, ${tx.array(claimed.groups)}, now() + ${ttlSeconds} * interval '1 second')`
    return {
      ok: true,
      refreshToken: nextToken,
      familyId: claimed.family_id,
      binding: { sub: claimed.sub, clientId: claimed.client_id, scopes: claimed.scopes, groups: claimed.groups },
    }
  })
}

/** Revokes every live row for (tenant, sub) on member removal or suspension. Not restored on
 * reactivation: the member must authorize the app again. */
export async function revokeRefreshTokensForSub(tx: Sql, tenantId: string, sub: string): Promise<void> {
  await tx`UPDATE mcp_oauth_refresh_tokens SET revoked_at = now()
            WHERE tenant_id = ${tenantId} AND sub = ${sub} AND revoked_at IS NULL`
}

// ── Connections ───────────────────────────────────────────────────────────────────────────────────────────
// A connected app is one or more refresh families of one (tenant, sub, client). A family is live when its
// newest row is unused, unrevoked and unexpired, and no row of it was ever revoked. The per-request check
// and the list use the same definition so they cannot disagree.

/**
 * Whether the connection an access token names is still live. Checked on every /mcp request so a
 * disconnect ends access at the next call. Every id from the token is matched, so another member's family
 * cannot vouch for it.
 */
export async function isConnectionLive(
  db: Pick<TenantDb, 'sql'>,
  c: { tenantId: string; sub: string; clientId: string; familyId: string },
): Promise<boolean> {
  const rows = await db.sql`
    SELECT 1 FROM mcp_oauth_refresh_tokens h
    WHERE h.tenant_id = ${c.tenantId} AND h.family_id = ${c.familyId} AND h.sub = ${c.sub} AND h.client_id = ${c.clientId}
      AND h.used_at IS NULL AND h.revoked_at IS NULL AND h.expires_at > now()
      AND NOT EXISTS (SELECT 1 FROM mcp_oauth_refresh_tokens r
                      WHERE r.tenant_id = h.tenant_id AND r.family_id = h.family_id AND r.revoked_at IS NOT NULL)
    LIMIT 1`
  return rows.length > 0
}

export interface ConnectedApp {
  clientId: string
  /** The name the app registered itself under. Untrusted free text, or null when it gave none. */
  name: string | null
  /** Hosts of its registered redirect URIs, which unlike the name it cannot simply claim. */
  hosts: string[]
  access: 'read' | 'write'
  connectedAt: Date
  /** The newest refresh of the connection, so accurate only to about an access token's lifetime. */
  lastUsedAt: Date
}

/** The live connections of one member, one row per app, most recently used first. */
export async function listConnectedApps(db: Pick<TenantDb, 'sql'>, tenantId: string, sub: string): Promise<ConnectedApp[]> {
  const rows = await db.sql<{ client_id: string; client_name: string | null; redirect_uris: string[] | null; write: boolean; connected_at: Date; last_used_at: Date }[]>`
    WITH live AS (
      SELECT h.client_id, h.scopes, h.created_at,
             (SELECT min(f.created_at) FROM mcp_oauth_refresh_tokens f
              WHERE f.tenant_id = h.tenant_id AND f.family_id = h.family_id) AS connected_at
      FROM mcp_oauth_refresh_tokens h
      WHERE h.tenant_id = ${tenantId} AND h.sub = ${sub}
        AND h.used_at IS NULL AND h.revoked_at IS NULL AND h.expires_at > now()
        AND NOT EXISTS (SELECT 1 FROM mcp_oauth_refresh_tokens r
                        WHERE r.tenant_id = h.tenant_id AND r.family_id = h.family_id AND r.revoked_at IS NOT NULL)
    )
    SELECT l.client_id, c.client_name, c.redirect_uris,
           bool_or('write' = ANY(l.scopes)) AS write, min(l.connected_at) AS connected_at, max(l.created_at) AS last_used_at
    FROM live l LEFT JOIN mcp_oauth_clients c ON c.tenant_id = ${tenantId} AND c.client_id = l.client_id
    GROUP BY l.client_id, c.client_name, c.redirect_uris
    ORDER BY max(l.created_at) DESC, l.client_id`
  return rows.map((r) => ({
    clientId: r.client_id, name: r.client_name, hosts: [...new Set((r.redirect_uris ?? []).map((u) => new URL(u).hostname))],
    access: r.write ? 'write' : 'read', connectedAt: r.connected_at, lastUsedAt: r.last_used_at,
  }))
}

/** Disconnects one app of one member (every family of tenant, sub, client). False when there was none,
 * including for another member's app or another workspace. */
export async function revokeConnectedApp(tx: Sql, tenantId: string, sub: string, clientId: string): Promise<boolean> {
  const rows = await tx`
    UPDATE mcp_oauth_refresh_tokens SET revoked_at = now()
    WHERE tenant_id = ${tenantId} AND sub = ${sub} AND client_id = ${clientId} AND revoked_at IS NULL
    RETURNING 1`
  return rows.length > 0
}
