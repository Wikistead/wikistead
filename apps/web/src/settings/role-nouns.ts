// Built-in grants and custom roles are both shown as roles. A built-in capability renders as its role noun
// (view→viewer). Built-in names are localized, while custom names are kept as written. The ids are wire/FGA data
// and only `roleDisplayName` turns them into words.
export type RoleNounKey = "view" | "comment" | "edit" | "moderate" | "manage" | "manageAccess" | "delete" | "share" | "settings";

export const CAP_NOUN: Record<RoleNounKey, string> = {
  view: "viewer",
  comment: "commenter",
  edit: "editor",
  moderate: "moderator",
  manage: "manager",
  manageAccess: "access-manager",
  delete: "deleter",
  share: "sharer",
  settings: "settings-editor",
};

/** Inverse of `CAP_NOUN`: the capability a built-in role name stands for (`manager` → `manage`). */
const NOUN_CAP = Object.fromEntries(Object.entries(CAP_NOUN).map(([cap, noun]) => [noun, cap])) as Record<string, RoleNounKey>;
export const nounCapability = (roleName: string): RoleNounKey | undefined => NOUN_CAP[roleName];

/** The noun for a wire capability. Unknown values pass through unchanged (a role name is already one). */
export const capNoun = (c: string): string => CAP_NOUN[c as RoleNounKey] ?? c;

type T = (key: string) => string;

/** Every built-in role id mapped to its `roleNames.*` key: the space/page nouns and the two tenant tiers. */
const BUILTIN_ROLE_KEY: Record<string, string> = {
  viewer: "viewer",
  commenter: "commenter",
  editor: "editor",
  moderator: "moderator",
  manager: "manager",
  "access-manager": "accessManager",
  deleter: "deleter",
  sharer: "sharer",
  "settings-editor": "settingsEditor",
  admin: "admin",
  member: "member",
};
/** Every built-in role id, so a test can mirror the set without copying it. */
export const BUILTIN_ROLE_IDS: readonly string[] = Object.keys(BUILTIN_ROLE_KEY);
/** The `roleNames.*` keys, for the test that requires every locale to carry each one. */
export const BUILTIN_ROLE_NAME_KEYS: readonly string[] = Object.values(BUILTIN_ROLE_KEY);

/**
 * Built-in or custom, supplied by the caller: a tenant may name a custom role `commenter` or `member`, and
 * that must not be translated.
 */
export type RoleRef = { builtin: string } | { custom: string };

/**
 * Display name for a role. Built-in ids are localized, custom names pass through, and an unknown
 * built-in id (from a newer server) is shown as-is, never as a missing key.
 */
export function roleDisplayName(role: RoleRef, t: T): string {
  if ("custom" in role) return role.custom;
  const key = Object.prototype.hasOwnProperty.call(BUILTIN_ROLE_KEY, role.builtin) ? BUILTIN_ROLE_KEY[role.builtin] : undefined;
  return key ? t(`roleNames.${key}`) : role.builtin;
}

/** Label for a held built-in capability. A moderator is shown as the edit role plus the add-on. */
export function presetLabel(cap: string, t: (key: string, o?: Record<string, unknown>) => string): string {
  if (cap === "moderate") return t("spaceMembers.editPlusModerator", { edit: capRoleName("edit", t), moderator: capRoleName("moderate", t) });
  return capRoleName(cap, t);
}

/**
 * Localized noun for a wire capability. Anything else is already a role name (the revoke payload's `via`
 * can carry a custom role name) and passes through unchanged.
 */
export const capRoleName = (c: string, t: T): string =>
  Object.prototype.hasOwnProperty.call(CAP_NOUN, c) ? roleDisplayName({ builtin: CAP_NOUN[c as RoleNounKey] }, t) : c;

// Page verbs each built-in role actually resolves to in the model, which can exceed the bundle its grant declares (a
// manager gets `moderate` through `space#moderator`). `role-capability-list.test.ts` checks this against
// a real OpenFGA store.
export const BUILTIN_EFFECTIVE_CAPS: Record<RoleNounKey, readonly string[]> = {
  view: ["view"],
  comment: ["view", "comment"],
  edit: ["view", "comment", "edit", "publish"],
  moderate: ["view", "comment", "edit", "moderate", "publish"],
  manage: ["view", "comment", "edit", "moderate", "publish", "delete", "share", "settings", "manage"],
  // manageAccess and settings are space-only verbs. Each row lists its own verb so these roles do not
  // look identical to `viewer`.
  manageAccess: ["view", "manageAccess"],
  delete: ["view", "delete"],
  share: ["view", "share"],
  settings: ["view", "settings"],
};

// What a page grant of a single relation confers, unlike the space composites above (a page `edit` cannot
// comment). Also checked by role-capability-list.
export const PAGE_GRANT_CAPS: Record<RoleNounKey, readonly string[]> = {
  view: ["view"],
  comment: ["view", "comment"],
  edit: ["view", "edit", "publish"],
  moderate: ["view", "comment", "edit", "moderate", "publish"],
  // No `moderate`: a space manager moderates via `space#moderator`, but a page manage grant does not.
  manage: ["view", "comment", "edit", "publish", "delete", "share", "settings", "manage"],
  // Space-only relations that pages never grant. The rows exist to keep the record total.
  manageAccess: [],
  delete: [],
  share: [],
  settings: [],
};

// What the tenant tiers confer, as resolved by the model (also checked by role-capability-list).
export const TENANT_TIER_CAPS: Record<"admin" | "member", readonly string[]> = {
  admin: ["createSpaces", "issueApiKeys", "manageConnections", "manageRoles", "viewAudit", "manageBilling"],
  // Default only: `space_creator` accepts a per-tenant `tenant#member` tuple that can be switched off.
  member: ["createSpaces"],
};

/**
 * What the two tiers confer in this tenant. The member tier depends on policy switches, so without
 * `defaults` it is undefined (unknown), which the picker shows differently from "nothing".
 */
export function tenantTierCaps(
  defaults: { createSpaces: boolean; issueApiKeys: boolean } | undefined,
): { member?: readonly string[]; admin: readonly string[] } {
  if (!defaults) return { admin: TENANT_TIER_CAPS.admin };
  const member = [
    ...(defaults.createSpaces ? ["createSpaces"] : []),
    ...(defaults.issueApiKeys ? ["issueApiKeys"] : []),
  ];
  return { member, admin: TENANT_TIER_CAPS.admin };
}

/** Display order, so the same set reads the same wherever it appears. */
const CAP_ORDER = ["view", "comment", "edit", "moderate", "publish", "delete", "share", "settings", "manage"];

/**
 * Each held capability plus everything it subsumes, per the table for that scope. Shared by tooltips and
 * the role editor so both show the same set.
 */
export function closureOf(held: readonly string[], table: Record<string, readonly string[]> = BUILTIN_EFFECTIVE_CAPS): readonly string[] {
  const out = new Set<string>();
  for (const h of held) {
    out.add(h);
    for (const c of table[h] ?? []) out.add(c);
  }
  return [...CAP_ORDER.filter((c) => out.has(c)), ...[...out].filter((c) => !CAP_ORDER.includes(c))];
}

/**
 * Capabilities to list for a row. `scope` picks the table: a space row holds a composite role, a page row
 * a single relation.
 */
export const effectiveCaps = (args: {
  builtinCapability?: string | null;
  roleCapabilities?: readonly string[] | null;
  scope?: "space" | "page" | "tenant";
}): readonly string[] => {
  // Tenant capabilities are independent relations that subsume nothing, so their closure table is empty.
  const table: Record<string, readonly string[]> = args.scope === "tenant" ? {} : args.scope === "page" ? PAGE_GRANT_CAPS : BUILTIN_EFFECTIVE_CAPS;
  if (args.roleCapabilities?.length) return closureOf(args.roleCapabilities, table);
  if (!args.builtinCapability) return [];
  return table[args.builtinCapability as RoleNounKey] ?? [args.builtinCapability];
};

/**
 * Columns the roles list ticks for a built-in role: its effective capabilities, which may differ from the declared bundle.
 */
export function builtinDisplayCaps(roleName: string, columns: readonly string[]): string[] {
  const key = nounCapability(roleName);
  if (!key) return [];
  return BUILTIN_EFFECTIVE_CAPS[key].filter((c) => columns.includes(c));
}

/** The space-scope vocabulary a role is described against (the custom-role editor's columns). */
export const SPACE_ROLE_VOCAB = ["view", "comment", "edit", "publish", "delete", "share", "settings", "moderate", "manageAccess"] as const;
/** The tenant-scope vocabulary (the workspace section's editor columns). */
export const TENANT_ROLE_VOCAB = ["createSpaces", "issueApiKeys", "manageConnections", "manageRoles", "viewAudit", "manageBilling"] as const;

/**
 * What a role can and cannot do, from the same `effectiveCaps` closure as the tooltip. `manage` subsumes
 * every space verb.
 */
export function canCannotParts(args: {
  builtinCapability?: string | null;
  roleCapabilities?: readonly string[] | null;
  scope: "space" | "page" | "tenant";
}): { can: readonly string[]; cannot: readonly string[] } {
  const can = effectiveCaps(args);
  const vocab: readonly string[] = args.scope === "tenant" ? TENANT_ROLE_VOCAB : SPACE_ROLE_VOCAB;
  const cannot = can.includes("manage") ? [] : vocab.filter((c) => !can.includes(c));
  return { can, cannot };
}

/** The one sentence a row, the editor and the picker all show. */
export function canCannotSentence(
  t: (key: string, o?: Record<string, unknown>) => string,
  args: Parameters<typeof canCannotParts>[0],
): string {
  const { can, cannot } = canCannotParts(args);
  const sep = t("adminRoles.capSeparator");
  const name = (c: string) => t(`adminRoles.cap.${c}`);
  // `can` always holds the input itself (the closure is reflexive), so callers pass a non-empty set.
  const canText = can.map(name).join(sep);
  return cannot.length
    ? t("adminRoles.canCannot", { can: canText, cannot: cannot.map(name).join(sep) })
    : t("adminRoles.canOnly", { can: canText });
}
