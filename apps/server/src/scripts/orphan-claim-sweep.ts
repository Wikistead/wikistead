// Sweep expired orphan-draft claims (`pnpm orphan:sweep`). A claim gives a tenant admin a temporary
// `manage` grant on an orphaned draft. The FGA model has no expiry condition for it, so this sweep
// revokes the grant and deletes the claim once `expires_at` passes. Idempotent and cross-tenant.
import postgres from 'postgres'
import { emit } from '@wikistead/events'
import { fgaClient, deleteTuples, isAlreadyConverged, resolveFgaReadOnly } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'
import { requireAdminUrl } from '../db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'

// `sql` must be an admin-role connection so the sweep sees every tenant. Returns the count expired.
// A claim whose grant could not be revoked keeps its row, so the next run tries again, and the run fails.
export async function sweepExpiredClaims(sql: postgres.Sql, fga: OpenFgaClient): Promise<number> {
  const expired = await sql<{ tenant_id: string; page_id: string; admin_sub: string }[]>`
    SELECT tenant_id, page_id, admin_sub FROM orphan_claims WHERE expires_at < now()
  `
  const failures: unknown[] = []
  for (const c of expired) {
    try {
      // manage is computed, so the grant lives on manage_direct
      await deleteTuples(fga, [{ user: `user:${c.admin_sub}`, relation: 'manage_direct', object: `page:${c.page_id}` }])
    } catch (err) {
      if (!isAlreadyConverged(err)) { failures.push(err); continue }
    }
    await sql`DELETE FROM orphan_claims WHERE tenant_id = ${c.tenant_id} AND page_id = ${c.page_id}`
    emit({ type: 'orphan_draft.claim_expired', tenantId: c.tenant_id, pageId: c.page_id, adminSub: c.admin_sub })
    // This emit reaches no webhook (the bridge lives in buildApp), on purpose: an unpublished draft
    // has no `page#space` tuple, so delivery could never pass the drain's existence check, and
    // sending a draft's page id outside the workspace would be a disclosure decision.
  }
  if (failures.length > 0) {
    throw new Error(`orphan:sweep could not revoke ${failures.length} of ${expired.length} expired grant(s)`, { cause: failures[0] })
  }
  return expired.length
}

// CLI entry: run only when invoked directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:orphan-claim-sweep') // before anything the run can fail on
  await resolveFgaReadOnly(process.env, { who: 'orphan-claim-sweep' }) // the environment often names no store
  const adminPool = postgres(requireAdminUrl('orphan-claim-sweep'))
  try {
    const n = await sweepExpiredClaims(adminPool, fgaClient)
    console.log(`orphan:sweep expired ${n} stale claim${n === 1 ? '' : 's'}`)
  } finally {
    await adminPool.end()
  }
}
