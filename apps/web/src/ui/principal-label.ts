// Labels for people whose name cannot be resolved (left the tenant, cross-tenant principal, orphan
// grant). Show "unnamed" plus a short id to tell rows apart, never the raw hex id. The row keeps its
// revoke control.
//
// Deleting an account rewrites its authorship references to a random `wdel_<uuid>`, shown as
// "Deleted user".
export const DELETED_SUB_PREFIX = 'wdel_';

/** Whether a stored subject (bare, or as a `user:` principal) is an erased person's tombstone. */
export function isDeletedSub(sub: string): boolean {
  return sub.replace(/^user:/, '').startsWith(DELETED_SUB_PREFIX);
}

export function shortPrincipalId(sub: string): string {
  const bare = sub.replace(/^user:/, '');
  return bare.length <= 12 ? bare : `${bare.slice(0, 8)}…`;
}

/**
 * The label for a person. `resolved` is the server's display name or null, and a blank name counts as
 * absent. `unknownLabel` is passed in translated so this stays pure.
 */
export function memberLabel(sub: string, resolved: string | null | undefined, unknownLabel: string, deletedLabel?: string): string {
  // No short id for a deleted user, and the tombstone itself is never shown.
  if (isDeletedSub(sub)) return deletedLabel ?? unknownLabel;
  const name = resolved?.trim();
  return name ? name : `${unknownLabel} (${shortPrincipalId(sub)})`;
}
