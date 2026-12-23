import type { OpenFgaClient } from '@openfga/sdk'
import type { Sql } from 'postgres'
import { writeTuples, deleteTuples, isAlreadyConverged } from '@wikistead/authz'

// Wire `members.groups` into FGA `group#member` so group grants resolve and
// group-granted members become @mentionable.

// Group names can contain characters FGA ids do not allow, so FGA sees a tenant-salted hash. Grants and
// sync must use this same function, because a second implementation would produce non-matching ids.
import { groupFgaId, groupGrantee } from '@wikistead/authz'
export { groupFgaId, groupGrantee }

// Reverse map for display, built from known group names since the id is a one-way hash. Unknown ids
// have no entry and callers fall back to the raw grantee.
export function groupNameByFgaId(tenantId: string, names: readonly string[]): Map<string, string> {
  return new Map(names.map((n) => [groupFgaId(tenantId, n), n]))
}

// Every group name the workspace can still resolve, including groups nobody currently belongs to whose
// names are stored on role mappings or assignments. Only ids missing from this list are orphans.
export async function knownGroupNames(db: { sql: Sql }): Promise<string[]> {
  const rows = await db.sql<{ g: string }[]>`
    SELECT DISTINCT unnest(groups) AS g FROM members WHERE groups IS NOT NULL
    UNION
    SELECT DISTINCT group_name AS g FROM group_role_mappings
    UNION
    SELECT DISTINCT group_name AS g FROM role_assignments WHERE group_name IS NOT NULL`
  return rows.map((r) => r.g)
}

// Names some member has actually signed in with. A name an admin typed before the IdP sent it is still
// valid, but shown as unconfirmed.
export async function confirmedGroupNames(db: { sql: Sql }): Promise<Set<string>> {
  const rows = await db.sql<{ g: string }[]>`
    SELECT DISTINCT unnest(groups) AS g FROM members WHERE groups IS NOT NULL`
  return new Set(rows.map((r) => r.g))
}

// Extract the name of a `group:<id>#member` grantee via the reverse map. Returns undefined if not a group
// grantee or the id isn't known.
export function resolveGroupName(grantee: string, byId: Map<string, string>): string | undefined {
  const m = /^group:([^#\s]+)#member$/.exec(grantee)
  return m ? byId.get(m[1]!) : undefined
}

// Sync a member's groups into FGA by diffing old and new, since writeTuples is not idempotent. Call inside
// the transaction that writes members.groups so an FGA failure rolls the row back.
export async function syncMemberGroups(
  fga: OpenFgaClient,
  tenantId: string,
  sub: string,
  prev: readonly string[],
  next: readonly string[],
): Promise<void> {
  const prevSet = new Set(prev)
  const nextSet = new Set(next)
  const tuple = (name: string) => ({ user: `user:${sub}`, relation: 'member', object: `group:${groupFgaId(tenantId, name)}` })
  const added = next.filter((g) => !prevSet.has(g)).map(tuple)
  const removed = prev.filter((g) => !nextSet.has(g)).map(tuple)
  // members.groups can be stale relative to FGA, so a tuple already in the target state counts as
  // success. On a batch failure, retry one tuple at a time and tolerate only already-converged errors
  // (checked by error code, since message text varies). Any other FGA error still fails the login.
  const converge = async (tuples: ReturnType<typeof tuple>[], op: 'write' | 'delete') => {
    if (!tuples.length) return
    const run = (batch: ReturnType<typeof tuple>[]) => op === 'write' ? writeTuples(fga, batch) : deleteTuples(fga, batch)
    try { await run(tuples) } catch {
      for (const t of tuples) {
        try { await run([t]) } catch (e) {
          if (!isAlreadyConverged(e)) throw e
        }
      }
    }
  }
  await converge(added, 'write')
  await converge(removed, 'delete')
}

// `members.groups` is the union of each connection's groups for the member, so signing in through a
// second connection with fewer groups does not demote the member.
export async function unionForMember(sql: Sql, tenantId: string, sub: string): Promise<string[]> {
  const rows = await sql<{ g: string }[]>`
    SELECT DISTINCT unnest(groups) AS g FROM member_connection_groups
    WHERE tenant_id = ${tenantId} AND member_sub = ${sub}`
  return rows.map((r) => r.g).sort()
}

// Called from every federated login upsert, in the transaction that writes `members.groups`. Callers
// pass `[]` for connections that do not trust the group claim. That contributes nothing to the union
// without erasing other connections' groups.
export async function recordConnectionGroups(
  sql: Sql,
  tenantId: string,
  connectionId: string,
  sub: string,
  groups: readonly string[],
): Promise<string[]> {
  await sql`
    INSERT INTO member_connection_groups (tenant_id, connection_id, member_sub, groups, updated_at)
    VALUES (${tenantId}, ${connectionId}, ${sub}, ${sql.array([...groups])}, now())
    ON CONFLICT (tenant_id, connection_id, member_sub) DO UPDATE SET groups = EXCLUDED.groups, updated_at = now()`
  return unionForMember(sql, tenantId, sub)
}

// When a connection stops trusting group claims, its members lose those groups immediately instead of
// at their next login: delete the connection's rows and resync each affected member.
export async function revokeConnectionGroups(
  sql: Sql,
  fga: OpenFgaClient,
  tenantId: string,
  connectionId: string,
): Promise<string[]> {
  const affected = await sql<{ member_sub: string }[]>`
    SELECT member_sub FROM member_connection_groups WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId}`
  if (affected.length === 0) return []
  await sql`DELETE FROM member_connection_groups WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId}`
  const subs = affected.map((r) => r.member_sub)
  const prevRows = await sql<{ sub: string; groups: string[] }[]>`
    SELECT sub, groups FROM members WHERE tenant_id = ${tenantId} AND sub = ANY(${subs})`
  const prevBySub = new Map(prevRows.map((r) => [r.sub, r.groups]))
  for (const sub of subs) {
    const next = await unionForMember(sql, tenantId, sub)
    await sql`UPDATE members SET groups = ${sql.array(next)}, updated_at = now() WHERE tenant_id = ${tenantId} AND sub = ${sub}`
    await syncMemberGroups(fga, tenantId, sub, prevBySub.get(sub) ?? [], next)
  }
  return subs
}

// Removes one member's groups from one connection, for self-service unlink. Call only when the
// connection is no longer in `resolveLoginConnections` for `sub` (which also excludes disabled
// connections), in the same transaction as the identity-link delete and the audit write.
export async function revokeMemberConnectionSlice(
  sql: Sql,
  fga: OpenFgaClient,
  tenantId: string,
  connectionId: string,
  memberSub: string,
): Promise<void> {
  const [row] = await sql<{ groups: string[] }[]>`
    SELECT groups FROM member_connection_groups
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId} AND member_sub = ${memberSub}`
  if (!row) return
  await sql`
    DELETE FROM member_connection_groups
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId} AND member_sub = ${memberSub}`
  const [prev] = await sql<{ groups: string[] }[]>`
    SELECT groups FROM members WHERE tenant_id = ${tenantId} AND sub = ${memberSub}`
  const next = await unionForMember(sql, tenantId, memberSub)
  await sql`UPDATE members SET groups = ${sql.array(next)}, updated_at = now() WHERE tenant_id = ${tenantId} AND sub = ${memberSub}`
  await syncMemberGroups(fga, tenantId, memberSub, prev?.groups ?? [], next)
}
