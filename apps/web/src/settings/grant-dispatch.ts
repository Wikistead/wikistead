// Turns the grant picker's state into the action Add performs, testable without rendering.
//
// A group action carries the group name, never a principal: the FGA id is a tenant-salted hash only the
// server can derive (`groupGrantee`), and a client-built `group:<name>#member` would grant nobody.

export type GrantTarget =
  | { kind: "user"; principal: string }
  | { kind: "group"; groupName: string };

export type GrantAction =
  | { path: "grant"; capability: string; target: GrantTarget }
  // A composite role: several single-capability grants in one server transaction.
  | { path: "grant-composite"; capabilities: string[]; target: GrantTarget }
  | { path: "assign"; roleId: string; target: GrantTarget }
  | { path: "none" };

// Built-ins granted as a bundle. The editor role needs `comment` too, since edit does not imply it.
export const COMPOSITE_BUILTINS: Record<string, string[]> = { edit: ["edit", "comment"] };


// The roster has one row per capability but a principal holds one role, so rows are folded per principal
// under the strongest: `manage`, then the independent admin verbs, then moderate, edit, comment, view.
const CAP_STRENGTH = ["manage", "moderate", "manageAccess", "delete", "share", "settings", "edit", "comment", "view"];
const strength = (cap: string): number => {
  const i = CAP_STRENGTH.indexOf(cap);
  return i === -1 ? CAP_STRENGTH.length : i; // unknown capabilities sort last
};

/** One entry per principal: the row that represents them, and everything it stands for. */
export function foldGrantsByPrincipal<T extends { grantee: string; capability: string }>(
  grants: readonly T[],
): { row: T; foldedCaps: string[] }[] {
  const byPrincipal = new Map<string, T[]>();
  for (const g of grants) byPrincipal.set(g.grantee, [...(byPrincipal.get(g.grantee) ?? []), g]);
  return [...byPrincipal.values()].map((held) => {
    const ordered = [...held].sort((a, b) => strength(a.capability) - strength(b.capability));
    // Revoking the row revokes every folded grant, so none become unremovable.
    return { row: ordered[0]!, foldedCaps: ordered.map((g) => g.capability) };
  });
}

// The capabilities revoked for a rendered grant row.
export function revokeCapsForRow(row: { capability: string; foldedCaps?: string[] }): string[] {
  return row.foldedCaps ?? [row.capability];
}

export function resolveGrantDispatch(args: {
  pick: string; // "builtin:<capability>" | "role:<roleId>"
  mode: "user" | "group";
  picked: { grantee: string } | null; // member mode: the chosen member, principal already formed
  groupName: string; // group mode: the name the server derives the id from
  // The page grant route takes one relation per call and offers no composite roles.
  noComposite?: boolean;
}): GrantAction {
  const target: GrantTarget | null =
    args.mode === "group"
      ? (args.groupName ? { kind: "group", groupName: args.groupName } : null)
      : (args.picked ? { kind: "user", principal: args.picked.grantee } : null);
  if (!target) return { path: "none" };

  if (args.pick.startsWith("role:")) {
    const roleId = args.pick.slice("role:".length);
    return roleId ? { path: "assign", roleId, target } : { path: "none" };
  }
  if (args.pick.startsWith("builtin:")) {
    const capability = args.pick.slice("builtin:".length);
    if (!capability) return { path: "none" };
    const bundle = args.noComposite ? undefined : (Object.hasOwn(COMPOSITE_BUILTINS, capability) ? COMPOSITE_BUILTINS[capability] : undefined);
    if (bundle) return { path: "grant-composite", capabilities: bundle, target };
    return { path: "grant", capability, target };
  }
  return { path: "none" };
}

// Same for the space mapping picker: a built-in capability or a custom role (builtinCapability XOR roleId).
export type MappingAction =
  | { kind: "builtin"; builtinCapability: string }
  | { kind: "role"; roleId: string }
  | { kind: "none" };

export function resolveMappingDispatch(pick: string): MappingAction {
  if (pick.startsWith("builtin:")) {
    const builtinCapability = pick.slice("builtin:".length);
    return builtinCapability ? { kind: "builtin", builtinCapability } : { kind: "none" };
  }
  if (pick.startsWith("role:")) {
    const roleId = pick.slice("role:".length);
    return roleId ? { kind: "role", roleId } : { kind: "none" };
  }
  return { kind: "none" };
}
