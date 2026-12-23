import type { TenantDb } from '../db/index.js'

// Refuses grants to a `user:` principal that is not a member of this tenant. Such a grant would report
// success, confer nothing, and leave a tuple no member deletion ever removes. Unlike group names, subs are
// never known before the user arrives, so there is no reason to accept them early.
//
// Call from route handlers after the resource's existence and authority checks, so a cross-tenant id still
// gets the uniform 404. The query runs under RLS, so another tenant's member counts as absent.
export async function assertGranteeIsMember(db: TenantDb, principal: string): Promise<void> {
  // Only user principals are checked, since groups may be granted before anyone in them signs in.
  if (!principal.startsWith('user:')) return
  const sub = principal.slice('user:'.length)
  const rows = await db.sql<{ one: number }[]>`SELECT 1 AS one FROM members WHERE sub = ${sub} LIMIT 1`
  if (rows.length > 0) return
  // 400 here: this is an admin-facing error about a bad argument.
  throw Object.assign(
    new Error('that principal is not a member of this tenant — grant access to somebody who is here'),
    { statusCode: 400, code: 'not_a_member' },
  )
}
