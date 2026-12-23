// The authorization-store id for an IdP group: a tenant-salted hash of the group name, since names
// may contain characters an FGA object id cannot. Shared by the membership sync and the store rebuild
// script, which must produce identical ids.
//
// NUL separates tenant and name because it cannot occur in either. It is written as the `\x00` escape
// so git does not treat the file as binary.
import { createHash } from 'node:crypto'

export function groupFgaId(tenantId: string, name: string): string {
  return createHash('sha256').update(`${tenantId}\x00${name}`).digest('hex').slice(0, 24)
}

/** The FGA grantee string for a group by name: `group:<id>#member`. */
export function groupGrantee(tenantId: string, name: string): string {
  return `group:${groupFgaId(tenantId, name)}#member`
}
