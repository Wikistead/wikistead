// What a space-scope capability grants, shared by the built-in member grant (spaces.ts) and custom-role
// assignment (roles.ts) so the two cannot disagree.
//
// `manage` maps to the single `manager` leaf, which the model expands to manage, moderator and page
// manage_from_space, and expanding it into a list would lose those. Custom roles cannot request it.
// builtin-grant-equivalence.test.ts checks this against a real OpenFGA store.
import type { SpaceCapability } from './routes/spaces.js'
import type { RoleCapability } from './routes/roles.js'

// The admin-class capability set, used by the role ceiling (roles.ts) and the space membership ceiling
// (spaces.ts). Includes `manageAccess` so a holder cannot appoint another holder through custom roles.
export const ADMIN_CLASS_ROLE_CAPS = new Set<RoleCapability>(['delete', 'share', 'settings', 'publish', 'moderate', 'manageAccess'])

// The Record type makes a capability with no row here a compile error. Otherwise its revoke would
// delete nothing and still answer 204.
export const SPACE_GRANT_RELATIONS = {
  // a view grant writes both, so member-only visibility resolves without widening `viewer`
  view: ['viewer', 'viewer_member'],
  comment: ['commenter'], // the per-principal space comment leaf pages inherit
  edit: ['editor_member'],
  moderate: ['moderator'],
  delete: ['deleter'],
  share: ['sharer'],
  settings: ['settings_editor'],
  publish: ['publisher'],
  manage: ['manager'], // superset leaf (see above)
  manageAccess: ['access_manager'], // the membership verb: custom-role only, admin-class
} as const satisfies Record<SpaceCapability | RoleCapability, readonly string[]>

export type SpaceGrantCapability = keyof typeof SPACE_GRANT_RELATIONS

export function spaceGrantRelations(capability: string): readonly string[] | undefined {
  // `hasOwn`, so inherited keys like `constructor` never match.
  return Object.hasOwn(SPACE_GRANT_RELATIONS, capability)
    ? SPACE_GRANT_RELATIONS[capability as SpaceGrantCapability]
    : undefined
}

// The tuples a grant of `capability` on `spaceId` writes for `grantee`, used by both grant paths.
export function spaceGrantTuplesFor(
  grantee: string,
  capability: string,
  spaceId: string,
): { user: string; relation: string; object: string }[] {
  const rels = spaceGrantRelations(capability)
  if (!rels) return []
  return rels.map((relation) => ({ user: grantee, relation, object: `space:${spaceId}` }))
}
