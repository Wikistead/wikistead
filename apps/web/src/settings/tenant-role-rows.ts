// The member table's role cell as pure data. A member holds exactly one built-in tier (a member column)
// plus custom roles (assignment rows that FGA expands).
import { roleDisplayName } from "./role-nouns";
import { memberLabel } from "../ui/principal-label";

export interface TenantAssignment {
  id: string;
  /** Null for a built-in grant (a tier has no roles row). */
  roleId: string | null;
  roleName: string;
  /** The tier a built-in grant carries, by mechanism, so a custom role named "admin" cannot pass. */
  builtin?: string;
  principal: string;
  managed?: boolean;
  groupName?: string;
  groupUnconfirmed?: boolean;
}
export interface TenantRoleDef { id: string; name: string; scope: string; capabilities?: readonly string[] }
export interface RowMember { sub: string; displayName: string | null; email: string | null; role: "admin" | "member"; groups?: string[] | null }

export interface TenantRoleRow {
  sub: string;
  builtin: "admin" | "member";
  /** Custom roles held. Removal is per assignment (the server's unassign is reference-counted), and two
   *  roles may share a capability. */
  custom: { assignmentId: string; roleId: string; roleName: string; managed: boolean }[];
  /** Tenant roles they do not hold, the only ones worth offering on this row. */
  addable: TenantRoleDef[];
}

const nameOf = (m: RowMember, unknownMember: string): string =>
  memberLabel(m.sub, m.displayName || m.email, unknownMember);

/** Filters the member table itself. */
export function filterMembers<T extends RowMember>(members: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...members];
  return members.filter((m) => [m.displayName, m.email, m.sub].some((f) => f && f.toLowerCase().includes(q)));
}

export function buildTenantRoleRows(
  members: readonly RowMember[],
  assignments: readonly TenantAssignment[],
  roles: readonly TenantRoleDef[],
): TenantRoleRow[] {
  const tenantRoles = roles.filter((r) => r.scope === "tenant");
  const bySub = new Map<string, TenantAssignment[]>();
  for (const a of assignments) {
    if (!a.principal.startsWith("user:")) continue; // groups are not rows in the member table
    const sub = a.principal.slice("user:".length);
    bySub.set(sub, [...(bySub.get(sub) ?? []), a]);
  }
  return members.map((m) => {
    // Built-in tenant grants are group-only, so a user's custom list is just the rows with a roleId.
    const held = (bySub.get(m.sub) ?? []).filter((a) => a.roleId !== null);
    const heldIds = new Set(held.map((a) => a.roleId));
    return {
      sub: m.sub,
      builtin: m.role,
      custom: held.map((a) => ({ assignmentId: a.id, roleId: a.roleId!, roleName: a.roleName, managed: a.managed === true })),
      // A role they already hold is not offered, since the server would answer 409.
      addable: tenantRoles.filter((r) => !heldIds.has(r.id)),
    };
  });
}

/** Group principals have no member row, so their grants are listed separately, as on the space screen. */
export interface GroupRoleRow { principal: string; label: string; held: { assignmentId: string; roleId: string | null; roleName: string; builtin?: string; managed: boolean }[] }
export function buildGroupRoleRows(
  assignments: readonly TenantAssignment[],
  unknownLabel: string,
  groupSuffix: string,
  // Note for a group the directory has not produced yet. Optional for callers with nothing to say.
  notSeenLabel?: string,
): GroupRoleRow[] {
  const byPrincipal = new Map<string, GroupRoleRow>();
  for (const a of assignments) {
    if (!a.principal.startsWith("group:")) continue;
    const row = byPrincipal.get(a.principal) ?? {
      principal: a.principal,
      // group-sync.ts owns the id. An unnamed one gets the orphan label and keeps its revoke, never the
      // raw hash.
      label: a.groupName
        ? `${a.groupName} (${groupSuffix}${a.groupUnconfirmed && notSeenLabel ? `, ${notSeenLabel}` : ""})`
        : `${unknownLabel} (${groupSuffix})`,
      held: [],
    };
    row.held.push({ assignmentId: a.id, roleId: a.roleId, roleName: a.roleName, builtin: a.builtin, managed: a.managed === true });
    byPrincipal.set(a.principal, row);
  }
  return [...byPrincipal.values()];
}

// One picker offers built-in tiers and custom roles. These are ids, and display names come from
// `roleDisplayName`.
export const BUILT_IN_TIERS = ["member", "admin"] as const;

export type RoleChoice =
  | { kind: "tier"; role: "admin" | "member" }
  | { kind: "custom"; roleId: string }
  | { kind: "none" };

/** The picker value is prefixed by mechanism so a custom role named "admin" is not mistaken for the
 *  tier, as in the space picker. */
export function resolveRoleChoice(value: string, addable: readonly TenantRoleDef[]): RoleChoice {
  if (value === "tier:admin" || value === "tier:member") {
    return { kind: "tier", role: value.slice("tier:".length) as "admin" | "member" };
  }
  if (value.startsWith("role:")) {
    const roleId = value.slice("role:".length);
    return addable.some((r) => r.id === roleId) ? { kind: "custom", roleId } : { kind: "none" };
  }
  return { kind: "none" };
}

// A member holds one role, so picking replaces it (the server converges at tenant scope) and the options
// include the current value.
/**
 * Tier capability panels. `member` depends on per-tenant switches, so the caller passes its list from the
 * live defaults. Without it the member tier has no panel.
 */
export function roleOptions(
  allRoles: readonly TenantRoleDef[],
  tierCaps: { member?: readonly string[]; admin?: readonly string[] } | undefined,
  // Required, so a picker cannot forget it and show the raw id.
  t: (key: string) => string,
): { value: string; label: string; roleCapabilities?: readonly string[] }[] {
  return [
    // From the tenant's live defaults, so a tenant with space creation off does not list it.
    ...BUILT_IN_TIERS.map((tier) => {
      const caps = tierCaps?.[tier as "member" | "admin"];
      const label = roleDisplayName({ builtin: tier }, t);
      return caps ? { value: `tier:${tier}`, label, roleCapabilities: caps } : { value: `tier:${tier}`, label };
    }),
    ...allRoles.filter((r) => r.scope === "tenant").map((r) => ({ value: `role:${r.id}`, label: r.name, roleCapabilities: r.capabilities })),
  ];
}

/** The custom role held, else the tier. Older data with several shows the first. Any choice replaces
 *  them, since the server sweeps on assign. */
export function currentRoleValue(row: TenantRoleRow): string {
  const held = row.custom[0];
  return held ? `role:${held.roleId}` : `tier:${row.builtin}`;
}

/** The group row's value, in the same mechanism-prefixed shape (a group can hold a tier). */
export function groupRoleValue(row: GroupRoleRow | undefined): string {
  const held = row?.held[0];
  if (!held) return "";
  return held.builtin ? `tier:${held.builtin}` : `role:${held.roleId}`;
}

/** Grants removable via the row's ⋯ menu. Directory-synced grants are skipped, since the directory
 *  removes them. */
export function revocableGroupGrants(row: GroupRoleRow | undefined): GroupRoleRow["held"] {
  return (row?.held ?? []).filter((h) => !h.managed);
}

/**
 * What each group grants, by name, for "<role> (via <group>)" on member rows. Built-ins are read from
 * `builtin`, so a custom role named "admin" cannot pass as the tier.
 */
export interface GroupConferredRole {
  /** What the member gets: a tier name or a custom role's name. */
  role: string;
  /** The group that grants it. */
  group: string;
  /** The tier, for a built-in. Absent for a custom role (drives the capability panel). */
  builtin?: string;
  /** The custom role's capabilities, when it is one. */
  capabilities?: readonly string[];
}

export function groupConferredRoles(
  assignments: readonly TenantAssignment[],
  // Custom role definitions, so a badge can show the same capability panel as a picker option. Optional.
  roles: readonly TenantRoleDef[] = [],
): GroupConferredRole[] {
  const byId = new Map(roles.map((r) => [r.id, r]));
  const out: GroupConferredRole[] = [];
  for (const a of assignments) {
    if (!a.principal.startsWith("group:") || !a.groupName) continue;
    if (a.builtin) { out.push({ role: a.builtin, group: a.groupName, builtin: a.builtin }); continue; }
    const caps = a.roleId ? byId.get(a.roleId)?.capabilities : undefined;
    out.push({ role: a.roleName, group: a.groupName, ...(caps ? { capabilities: caps } : {}) });
  }
  return out;
}

/**
 * Members and groups in one list, since both hold tenant roles. Pure, so it can be tested without a DOM.
 */
export interface UnifiedRow {
  key: string;
  kind: "user" | "group";
  label: string;
  /** Users only: the row's Select needs the member's sub to change their tier. */
  sub?: string;
  /** Admin-holding groups this person belongs to. Group grants show as separate markers, never as the
   *  Select's value. */
  /** Every role a group grants this member, one badge per role and group. */
  groupRoles?: GroupConferredRole[];
  /** Groups only: its assignments, tiers included. */
  group?: GroupRoleRow;
  /** The group's name as typed, if the directory has not produced it yet. */
  unconfirmed?: boolean;
}

export function buildUnifiedRows(
  members: readonly RowMember[],
  groups: readonly GroupRoleRow[],
  unconfirmedPrincipals: ReadonlySet<string> = new Set(),
  conferred: readonly GroupConferredRole[] = [],
  // Translated label for a member with no name, passed in like the other words this module uses.
  unknownMember = "",
): UnifiedRow[] {
  const rows: UnifiedRow[] = [
    ...members.map((m) => {
      const carried = new Set(m.groups ?? []);
      // One badge per (role, group) pair.
      const groupRoles = conferred.filter((c) => carried.has(c.group));
      return {
        key: `user:${m.sub}`,
        kind: "user" as const,
        label: nameOf(m, unknownMember),
        sub: m.sub,
        ...(groupRoles.length ? { groupRoles } : {}),
      };
    }),
    ...groups.map((g) => ({
      key: g.principal,
      kind: "group" as const,
      label: g.label,
      group: g,
      unconfirmed: unconfirmedPrincipals.has(g.principal),
    })),
  ];
  // One order for both kinds, so groups are not sorted to the bottom.
  return rows.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}
