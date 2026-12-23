// The last-admin check, shared by the member console, member removal and SCIM deactivation.
import type { Sql } from 'postgres'

// Whether removing `sub`'s admin role would leave the tenant with no active admin. A tenant without an
// admin cannot be repaired from inside the product, so every path that removes admin (including IdP and
// SCIM changes) must use this. Deactivated admins keep role='admin', so they are excluded.
export async function isLastAdmin(sql: Sql, sub: string): Promise<boolean> {
  // Counting on an unscoped handle would include other tenants' admins and fail open, so require the
  // RLS tenant context to be set.
  const [scope] = await sql<{ t: string | null }[]>`SELECT current_setting('app.tenant_id', TRUE) AS t`
  if (!scope?.t) throw new Error('isLastAdmin: the handle is not tenant-scoped (app.tenant_id unset)')
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM members WHERE role = 'admin' AND sub <> ${sub} AND deactivated_at IS NULL`
  return (row?.n ?? 0) === 0
}

// The 409 body. `last_admin`: nobody else holds admin. `last_direct_admin`: a group holds admin, but
// group membership can change at the IdP, so at least one directly granted admin must remain.
export async function lastAdminRefusal(sql: Sql): Promise<{ error: string; code: string }> {
  const [g] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM role_assignments
    WHERE resource_type = 'tenant' AND builtin_capability = 'admin' AND principal LIKE ${'group:%'}`
  return (g?.n ?? 0) > 0
    ? {
        error: 'a group holds admin, but group-conferred admins can be lost at the IdP — at least one directly granted admin must remain',
        code: 'last_direct_admin',
      }
    : { error: 'cannot change the last admin', code: 'last_admin' }
}
