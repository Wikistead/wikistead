// Custom role definitions and role assignments.
//
// A role is a tenant-scoped named bundle of capabilities. OpenFGA remains the source of truth for
// authorization: a role only becomes tuples when an assignment expands it. Defining roles requires a
// tenant admin and the `customRoles` entitlement. After a downgrade, existing grants keep working.
// Listing needs only a tenant admin, so every plan sees the same role picker.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { deprecatedAlias } from '../api-version.js'
import type { OpenFgaClient, Tuple } from '@openfga/sdk'
import { randomUUID } from 'node:crypto'
import { requireTenantAdmin, requireRoleManager, isTenantAdmin, check, checkRelation, writeTuples, deleteTuples } from '@wikistead/authz'
import { resolveEntitlements } from '@wikistead/entitlements'
import { BUILTIN_ROLE_DISPLAY_NAMES } from '@wikistead/i18n-shared'
import { entitlementDenied } from '../entitlement-ux.js'
import { auditIfEntitled } from '../audit/sink.js'
import type { AuditChanges } from '../audit/sink.js'
import { enqueueOutbox, processOutboxAsync } from '../search/index.js'
import type { SearchDriver } from '../search/index.js'
import { reindexPublishedPages, spaceCallMovesAdminClass, spaceCapsHeldBy } from './spaces.js'
import { assertGranteeIsMember } from '../auth/member-principal.js'
import { spaceGrantTuplesFor, ADMIN_CLASS_ROLE_CAPS } from '../space-grant-expansion.js'
import { groupGrantee, groupNameByFgaId, knownGroupNames, confirmedGroupNames, resolveGroupName } from '../auth/group-sync.js'
import { resolveAuthorIdentities } from '../author-identity.js'
import { withTenantTx, type TenantDb } from '../db/index.js'
import type { Sql } from 'postgres'
import { problem, problemFromLegacy } from '../problem.js'
import { openCursor, sealNext } from '../pagination-cursor.js'

// Capabilities a custom resource role may bundle. `manage` is the built-in superset and is excluded.
// `manageAccess` has no built-in, so a custom role is the only way to grant it. It is admin-class, so
// assigning a role that bundles it still requires `manage`.
export const ROLE_CAPABILITIES = ['view', 'comment', 'edit', 'publish', 'delete', 'share', 'settings', 'moderate', 'manageAccess'] as const
export type RoleCapability = (typeof ROLE_CAPABILITIES)[number]

// ADMIN_CLASS_ROLE_CAPS: resource capabilities that the page grant ceiling puts behind `manage`.
// Assigning a role that bundles any of them at page scope requires the assigner's page `manage`, so a
// `share`-only holder cannot escalate someone to admin class. Defined in space-grant-expansion.ts
// because spaces.ts needs it too.
export { ADMIN_CLASS_ROLE_CAPS } from '../space-grant-expansion.js'

// Tenant-scope capabilities (actions whose target does not exist yet). Disjoint from the resource
// vocabulary, and parseDefinition enforces this per scope.
export const TENANT_ROLE_CAPABILITIES = ['createSpaces', 'issueApiKeys', 'manageConnections', 'manageRoles', 'viewAudit', 'manageBilling'] as const
export type TenantRoleCapability = (typeof TENANT_ROLE_CAPABILITIES)[number]
export type AnyRoleCapability = RoleCapability | TenantRoleCapability
export type RoleScope = 'resource' | 'tenant'

// Built-in roles are virtual (reserved names with no rows). They are listed alongside custom roles and map
// to fixed FGA relations. Custom roles map to capability bundles.
const BUILT_IN_ROLES: { name: string; capabilities: string[] }[] = [
  { name: 'viewer', capabilities: ['view'] },
  // Same FGA leaves a custom role bundling `comment` expands to.
  { name: 'commenter', capabilities: ['comment'] },
  { name: 'editor', capabilities: ['view', 'comment', 'edit', 'publish'] },
  { name: 'moderator', capabilities: ['moderate'] },
  { name: 'manager', capabilities: ['view', 'comment', 'edit', 'publish', 'delete', 'share', 'settings'] },
  // Single-capability roles (`deleter`, `sharer`, `settings-editor`, ...) are intentionally not
  // built-ins: fine-grained roles are what the `customRoles` entitlement provides.
]
// `editor` means edit + comment, whether granted directly or through a group. Must match the web's
// COMPOSITE_BUILTINS.
const COMPOSITE_BUILTINS: Record<string, string[]> = { edit: ['edit', 'comment'] }
export const builtinBundle = (cap: string): string[] => COMPOSITE_BUILTINS[cap] ?? [cap]
// `admin` and `member` are the built-in tenant tiers. Existing rows that already use a reserved name
// keep it (see parseDefinition).
const RESERVED_NAMES = new Set([...BUILT_IN_ROLES.map((r) => r.name), 'admin', 'member', 'owner'])
// Also reserve the localized display names of those built-ins, so a custom role cannot look like a
// built-in in another language.
const RESERVED_DISPLAY_NAMES = new Set(
  Object.values(BUILTIN_ROLE_DISPLAY_NAMES).flatMap((byId) =>
    Object.entries(byId).filter(([id]) => RESERVED_NAMES.has(id)).map(([, shown]) => shown.toLocaleLowerCase())),
)
const isReservedName = (name: string): boolean => RESERVED_NAMES.has(name.toLowerCase()) || RESERVED_DISPLAY_NAMES.has(name.toLocaleLowerCase())

interface RoleRow { id: string; name: string; capabilities: string[]; scope: RoleScope; created_at: Date; updated_at: Date }

// Capability -> page relation written by an assignment. Mirrors fgaRelationForCap (pages.ts).
// Partial because `manageAccess` is space-only, and expansionTuples rejects unmapped capabilities with 400.
const PAGE_CAP_RELATION: Partial<Record<RoleCapability, string>> = {
  view: 'view_direct', comment: 'comment_direct', edit: 'edit_direct', moderate: 'moderate',
  delete: 'delete_direct', share: 'share_direct', settings: 'settings_direct', publish: 'publish_direct',
}
// The space table lives in space-grant-expansion.ts and is shared with built-in member grants, so both
// paths agree on what a capability confers.

// Tenant capability -> tenant relation. None of these confer page view, so tenant assignments never
// need a search reindex.
export const TENANT_CAP_RELATION: Record<TenantRoleCapability, string> = {
  createSpaces: 'space_creator',
  issueApiKeys: 'api_key_issue',
  // Lets someone manage sign-in methods without being a tenant admin.
  manageConnections: 'manage_connections',
  manageRoles: 'manage_roles',
  viewAudit: 'view_audit',
  manageBilling: 'manage_billing',
}

// `allowSuperset` is set only by the built-in grant path, which may grant `manage` and the tenant tiers.
// Custom roles cannot request those (parseDefinition refuses them), and the checks here are a second layer.
export function expansionTuples(resourceType: 'page' | 'space' | 'tenant', resourceId: string, principal: string, cap: AnyRoleCapability, allowSuperset = false): { user: string; relation: string; object: string }[] {
  if (resourceType === 'tenant') {
    // Tenant tiers are not in TENANT_CAP_RELATION: a `manageRoles` holder must not be able to define a
    // role that carries `admin`.
    if ((cap as string) === 'admin' || (cap as string) === 'member') {
      if (!allowSuperset) throw Object.assign(new Error(`capability "${cap}" is not assignable at tenant scope`), { statusCode: 400 })
      return [{ user: principal, relation: cap, object: `tenant:${resourceId}` }]
    }
    const rel = TENANT_CAP_RELATION[cap as TenantRoleCapability]
    if (!rel) throw Object.assign(new Error(`capability "${cap}" is not assignable at tenant scope`), { statusCode: 400 })
    return [{ user: principal, relation: rel, object: `tenant:${resourceId}` }]
  }
  if (TENANT_CAP_RELATION[cap as TenantRoleCapability]) {
    throw Object.assign(new Error(`capability "${cap}" is a tenant capability — not assignable at ${resourceType} scope`), { statusCode: 400 })
  }
  if (resourceType === 'page') {
    // Page `manage` (the `manage_direct` leaf) is only written by built-in grants.
    if (cap === ('manage' as AnyRoleCapability)) {
      if (!allowSuperset) throw Object.assign(new Error(`capability "manage" is not assignable at page scope`), { statusCode: 400 })
      return [{ user: principal, relation: 'manage_direct', object: `page:${resourceId}` }]
    }
    const pageRel = PAGE_CAP_RELATION[cap as RoleCapability]
    if (!pageRel) throw Object.assign(new Error(`capability "${cap}" is not assignable at page scope`), { statusCode: 400, code: 'capability_not_assignable_at_scope' })
    return [{ user: principal, relation: pageRel, object: `page:${resourceId}` }]
  }
  // The shared space table includes `manage` for built-in grants, so refuse it explicitly here for
  // everything else.
  if (!allowSuperset && !ROLE_CAPABILITIES.includes(cap as RoleCapability)) {
    throw Object.assign(new Error(`capability "${cap}" is not assignable at space scope`), { statusCode: 400 })
  }
  const tuples = spaceGrantTuplesFor(principal, cap, resourceId)
  if (tuples.length === 0) throw Object.assign(new Error(`capability "${cap}" is not assignable at space scope`), { statusCode: 400 })
  return tuples
}

const forbidden = () => Object.assign(new Error('forbidden'), { statusCode: 403 })

// Authority to assign or unassign a role is checked by requireAssignmentAuthority, per scope:
//   - tenant: tenant admin.
//   - space:  `manageAccess`, or `manage` when an admin-class capability is involved.
//   - page:   page `share`, plus page `manage` if any bundled capability is admin-class. One
//             over-ceiling capability rejects the whole assignment.
// A tenant admin passes every resource scope outside personal spaces.
//
// assignRoleInTx is the shared assign path for the HTTP route and group grants. Callers must already
// have checked scope, existence (404) and authority. It reads existing tuples, writes the row and tuples
// in one transaction (FGA last), and reindexes search. Returns the assignment id, or 409 on a duplicate.
export async function assignRoleInTx(
  db: TenantDb, fga: OpenFgaClient, searchDriver: SearchDriver,
  args: {
    tenant: { id: string; plan: string }; roleId: string | null; capabilities: AnyRoleCapability[];
    resourceType: 'page' | 'space' | 'tenant'; resourceId: string; principal: string;
    actorSub: string; origin?: 'manual' | 'mapping' | 'default' | 'invite';
    // Group name, stored with the grant: a group's FGA id is a one-way hash and cannot be displayed.
    groupName?: string;
    // For built-in grants (which have no roles row): the capability. roleId must then be null.
    builtinCapability?: string;
    // 'ignore' makes a repeated built-in grant idempotent and returns the existing row's id.
    onDuplicate?: 'conflict' | 'ignore';
    // Audit action. Built-in grants record `space.access_granted`.
    auditAction?: string;
    // For callers that cannot resolve the plan, so they cannot audit correctly.
    skipAudit?: boolean;
    // Runs inside the transaction right after the INSERT, so a dependent row commits atomically with
    // the assignment. A throw rolls the assignment back.
    afterAssign?: (tx: Sql, assignmentId: string) => Promise<void>;
  },
): Promise<string> {
  const { tenant, roleId, capabilities: caps, resourceType, resourceId, principal, actorSub } = args
  const origin = args.origin ?? 'manual'
  const allTuples = caps.map((c) => ({ cap: c, tuples: expansionTuples(resourceType, resourceId, principal, c, args.builtinCapability !== undefined) }))
  // one principal on one object, so at most one tuple per relation (~15).
  const { tuples: existingTuples } = await fga.read({ user: principal, object: `${resourceType}:${resourceId}` })
  const existing = new Set((existingTuples ?? []).map((t: Tuple) => `${t.key?.relation}|${t.key?.user}`))
  const owned: AnyRoleCapability[] = []
  const toWrite: { user: string; relation: string; object: string }[] = []
  for (const { cap, tuples } of allTuples) {
    const missing = tuples.filter((t) => !existing.has(`${t.relation}|${t.user}`))
    toWrite.push(...missing)
    if (missing.length === tuples.length) owned.push(cap)
  }
  // A built-in grant always owns its capability. A pre-existing rowless tuple (a legacy grant, or the
  // creator's `manager` leaf) is the same grant, untracked. Otherwise revoking would delete the row but
  // leave the tuple. Shared leaves are protected on revoke by the reference count.
  if (args.builtinCapability !== undefined) {
    owned.length = 0
    owned.push(...caps)
  }
  const outcome = await db.tx(async (tx) => {
    const o = await assignRoleTxCore(tx, args, { owned, toWrite })
    // FGA last, inside the transaction.
    if (o.toWrite.length) await writeTuples(fga, o.toWrite)
    return o
  })
  if (outcome.outboxId) processOutboxAsync(searchDriver, outcome.outboxId, { tenantId: tenant.id, pageId: resourceId, operation: 'upsert' })
  if (outcome.existingId) return outcome.existingId
  if (resourceType === 'space') await reindexPublishedPages(db, searchDriver, tenant.id, resourceId)
  return outcome.id!
}

// Like assignRoleInTx, but inside a transaction the caller owns: invite acceptance, so a crash cannot
// leave a new member without the role they were invited with, and grants carried off a folder.
export async function assignRoleWithinTx(
  tx: Sql, fga: OpenFgaClient,
  args: {
    tenant: { id: string; plan: string }; roleId: string | null; capabilities: AnyRoleCapability[];
    resourceType: 'page' | 'space' | 'tenant'; resourceId: string; principal: string;
    actorSub: string; origin?: 'manual' | 'mapping' | 'default' | 'invite';
    groupName?: string;
    builtinCapability?: string; skipAudit?: boolean;
    auditAction?: string; onDuplicate?: 'conflict' | 'ignore';
  },
): Promise<string | null> {
  const tuples = args.capabilities.flatMap((c) => expansionTuples(args.resourceType, args.resourceId, args.principal, c, args.builtinCapability !== undefined))
  // one principal on one object, bounded by the type's relation count.
  const { tuples: existingTuples } = await fga.read({ user: args.principal, object: `${args.resourceType}:${args.resourceId}` })
  const existing = new Set((existingTuples ?? []).map((t: Tuple) => `${t.key?.relation}|${t.key?.user}`))
  const toWrite = tuples.filter((t) => !existing.has(`${t.relation}|${t.user}`))
  const outcome = await assignRoleTxCore(tx, args, { owned: args.capabilities, toWrite })
  if (outcome.toWrite.length) await writeTuples(fga, outcome.toWrite)
  return outcome.id ?? outcome.existingId
}

// Transactional assign body. The caller writes the returned FGA tuples once (FGA does not roll back with
// the transaction), so a composite grant can run several capabilities in one transaction.
interface AssignTxOutcome { id: string | null; existingId: string | null; outboxId: string | null; toWrite: { user: string; relation: string; object: string }[] }
async function assignRoleTxCore(
  tx: Sql,
  args: {
    tenant: { id: string; plan: string }; roleId: string | null;
    resourceType: 'page' | 'space' | 'tenant'; resourceId: string; principal: string;
    actorSub: string; origin?: 'manual' | 'mapping' | 'default' | 'invite';
    groupName?: string;
    builtinCapability?: string; onDuplicate?: 'conflict' | 'ignore'; auditAction?: string; skipAudit?: boolean;
    afterAssign?: (tx: Sql, assignmentId: string) => Promise<void>;
  },
  pre: { owned: AnyRoleCapability[]; toWrite: { user: string; relation: string; object: string }[] },
): Promise<AssignTxOutcome> {
  const { tenant, roleId, resourceType, resourceId, principal, actorSub } = args
  const origin = args.origin ?? 'manual'
  const id = randomUUID()
  const builtin = args.builtinCapability ?? null
  const dup = builtin
    ? await tx<{ id: string }[]>`
        SELECT id FROM role_assignments WHERE builtin_capability = ${builtin} AND resource_type = ${resourceType} AND resource_id = ${resourceId} AND principal = ${principal}`
    : await tx<{ id: string }[]>`
        SELECT id FROM role_assignments WHERE role_id = ${roleId} AND resource_type = ${resourceType} AND resource_id = ${resourceId} AND principal = ${principal}`
  if (dup.length) {
    // Name the capability: on a composite grant the collision may be on a part the admin did not pick.
    if (args.onDuplicate !== 'ignore') {
      throw Object.assign(new Error(builtin ? `already assigned: ${builtin}` : 'already assigned'), { statusCode: 409 })
    }
    // Idempotent: leave the existing row alone. Still audit, so the audit log matches the webhooks the
    // caller emits, and only the reindex is skipped.
    if (!args.skipAudit) await auditIfEntitled(tx, tenant, { actor: `user:${actorSub}`, action: args.auditAction ?? 'role.assigned', target: `${resourceType}:${resourceId}` })
    return { id: null, existingId: dup[0].id, outboxId: null, toWrite: [] }
  }
  await tx`INSERT INTO role_assignments (id, tenant_id, role_id, builtin_capability, resource_type, resource_id, principal, owned_capabilities, origin, group_name)
           VALUES (${id}, ${tenant.id}, ${roleId}, ${builtin}, ${resourceType}, ${resourceId}, ${principal}, ${pre.owned as string[]}, ${origin}, ${args.groupName?.trim() || null})`
  if (args.afterAssign) await args.afterAssign(tx, id)
  if (!args.skipAudit) await auditIfEntitled(tx, tenant, { actor: `user:${actorSub}`, action: args.auditAction ?? 'role.assigned', target: `${resourceType}:${resourceId}` })
  const o = resourceType === 'page' ? await enqueueOutbox(tx, { tenantId: tenant.id, pageId: resourceId, operation: 'upsert' }) : null
  return { id, existingId: null, outboxId: o, toWrite: pre.toWrite }
}

// Composite built-in grant (e.g. `editor` = edit + comment) at space scope: one row per capability, all
// in one transaction. Each part is audited and idempotent on its own.
export async function assignBuiltinCompositeInTx(
  db: TenantDb, fga: OpenFgaClient, searchDriver: SearchDriver,
  args: {
    tenant: { id: string; plan: string }; spaceId: string; principal: string; actorSub: string;
    capabilities: string[]; auditAction?: string; skipAudit?: boolean;
    groupName?: string;
    // `afterArms` runs inside the same transaction, e.g. to write the owning group mapping row.
    origin?: 'manual' | 'mapping' | 'default' | 'invite';
    onDuplicate?: 'conflict' | 'ignore';
    afterArms?: (tx: Sql, ids: { cap: string; id: string }[]) => Promise<void>;
  },
): Promise<{ cap: string; id: string }[]> {
  const { tenant, spaceId, principal, actorSub } = args
  // one principal on one object, so at most one tuple per relation (~15).
  const { tuples: existingTuples } = await fga.read({ user: principal, object: `space:${spaceId}` })
  const existing = new Set((existingTuples ?? []).map((t: Tuple) => `${t.key?.relation}|${t.key?.user}`))
  const arms = args.capabilities.map((cap) => ({
    cap,
    toWrite: expansionTuples('space', spaceId, principal, cap as AnyRoleCapability, true).filter((t) => !existing.has(`${t.relation}|${t.user}`)),
  }))
  const assigned = await db.tx(async (tx) => {
    const all: { user: string; relation: string; object: string }[] = []
    const ids: { cap: string; id: string }[] = []
    for (const arm of arms) {
      const o = await assignRoleTxCore(tx, {
        tenant, roleId: null, builtinCapability: arm.cap,
        resourceType: 'space', resourceId: spaceId, principal, actorSub,
        onDuplicate: args.onDuplicate ?? 'ignore', auditAction: args.auditAction, skipAudit: args.skipAudit,
        origin: args.origin, groupName: args.groupName,
      }, { owned: [arm.cap as AnyRoleCapability], toWrite: arm.toWrite })
      all.push(...o.toWrite)
      ids.push({ cap: arm.cap, id: (o.id ?? o.existingId)! })
    }
    if (args.afterArms) await args.afterArms(tx, ids)
    const seen = new Set<string>()
    const deduped = all.filter((t) => { const k = `${t.relation}|${t.user}|${t.object}`; if (seen.has(k)) return false; seen.add(k); return true })
    if (deduped.length) await writeTuples(fga, deduped)
    return ids
  })
  await reindexPublishedPages(db, searchDriver, tenant.id, spaceId)
  return assigned
}

// Unassign by assignment id. The caller has already checked authority. `stillCovered` lists what the
// principal still holds through other assignments, so the UI can say "removed, but X still grants this".
export interface UnassignOutcome {
  deleted: boolean
  // `via` names the covering assignment (role name or built-in capability). It is omitted for callers who
  // may not read role names (see redactCoverage).
  stillCovered: { capability: string; via?: string }[]
}

// Role names are tenant-wide and gated on `manage`, while page grants only need `share`. Strip the
// names for callers who could not read them from the role endpoints.
export function redactCoverage<T extends { capability: string; via?: string }>(
  covered: T[], mayReadNames: boolean,
): { capability: string; via?: string }[] {
  return mayReadNames ? covered : covered.map((c) => ({ capability: c.capability }))
}
export async function unassignRoleInTx(
  db: TenantDb, fga: OpenFgaClient, searchDriver: SearchDriver,
  args: {
    tenant: { id: string; plan: string }; assignmentId: string; actorSub: string;
    // Built-in grants pass their own audit action.
    auditAction?: string; skipAudit?: boolean;
  },
): Promise<UnassignOutcome> {
  let deleted = false
  let stillCovered: { capability: string; via?: string }[] = []
  let resourceType = 'page' as 'page' | 'space' | 'tenant'
  let resourceId = ''
  // Coverage is decided from the tuples FGA actually holds, since a legacy rowless tuple grants access
  // without a row. Read them before the transaction. The transaction re-reads the row FOR UPDATE.
  const [pre] = await db.sql<{ principal: string; resource_type: 'page' | 'space' | 'tenant'; resource_id: string }[]>`
    SELECT principal, resource_type, resource_id FROM role_assignments WHERE id = ${args.assignmentId}`
  let held: Set<string> | undefined
  if (pre) {
    // one principal on one object, bounded by the type's relation count.
    const { tuples } = await fga.read({ user: pre.principal, object: `${pre.resource_type}:${pre.resource_id}` })
    held = new Set((tuples ?? []).map((t: Tuple) => t.key?.relation ?? ''))
  }
  const oid = await db.tx(async (tx) => {
    const r = await unassignRoleTxCore(tx, { ...args, heldRelations: held })
    if (!r) return null
    deleted = true
    stillCovered = r.stillCovered
    resourceType = r.resourceType
    resourceId = r.resourceId
    // FGA last, inside the transaction: a failure rolls the row deletion back.
    if (r.toDelete.length) await deleteTuples(fga, r.toDelete)
    return r.outboxId
  })
  if (oid) processOutboxAsync(searchDriver, oid, { tenantId: args.tenant.id, pageId: resourceId, operation: 'upsert' })
  if (deleted && resourceType === 'space') await reindexPublishedPages(db, searchDriver, args.tenant.id, resourceId)
  return { deleted, stillCovered }
}

// Transactional unassign body, so a composite grant (`editor` is two rows) is revoked atomically. The
// caller deletes the returned tuples once, since FGA does not roll back with the transaction.
interface UnassignTxOutcome {
  resourceType: 'page' | 'space' | 'tenant'; resourceId: string; outboxId: string | null
  toDelete: { user: string; relation: string; object: string }[]
  // Capabilities this assignment conferred that the principal still holds through something else.
  stillCovered: { capability: string; via?: string }[]
}
export async function unassignRoleTxCore(
  tx: Sql,
  args: {
    tenant: { id: string; plan: string }; assignmentId: string; actorSub: string; auditAction?: string; skipAudit?: boolean
    // The principal's current relations on the resource, read before the transaction. When absent,
    // coverage is decided from rows only.
    heldRelations?: Set<string>
  },
): Promise<UnassignTxOutcome | null> {
  interface AsgRow { id: string; role_id: string; resource_type: 'page' | 'space' | 'tenant'; resource_id: string; principal: string; owned_capabilities: string[]; capabilities: string[] }
  {
    // LEFT JOIN: built-in grants have no roles row.
    const [asg] = await tx<AsgRow[]>`
      SELECT a.id, a.role_id, a.resource_type, a.resource_id, a.principal, a.owned_capabilities,
             COALESCE(r.capabilities, ARRAY[a.builtin_capability]) AS capabilities
      FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id WHERE a.id = ${args.assignmentId} FOR UPDATE OF a`
    if (!asg) return null
    // Defensive: the members routes already keep at least one admin, so this should not trigger.
    if (asg.resource_type === 'tenant' && asg.role_id === null && (asg.capabilities ?? []).includes('admin')) {
      const [adm] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM members WHERE role = 'admin' AND deactivated_at IS NULL`
      if ((adm?.n ?? 0) === 0) throw Object.assign(new Error('cannot remove the last admin'), { statusCode: 409 })
    }
    // Other assignments for the same principal and resource (including built-in grants) keep their
    // shared tuples alive. `via` labels each for the response.
    const others = await tx<{ id: string; capabilities: string[]; via: string }[]>`
      SELECT a.id, COALESCE(r.capabilities, ARRAY[a.builtin_capability]) AS capabilities,
             COALESCE(r.name, a.builtin_capability) AS via
      FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.id != ${asg.id} AND a.resource_type = ${asg.resource_type} AND a.resource_id = ${asg.resource_id} AND a.principal = ${asg.principal}
      FOR UPDATE OF a`
    const stillCovered = new Set(others.flatMap((o) => o.capabilities))
    const ownedCaps = asg.owned_capabilities as AnyRoleCapability[]
    // Delete only tuples that exist: FGA fails the whole write if one is missing, and a grant may hold
    // only part of its expansion (legacy rows, earlier partial writes). This also keeps it idempotent.
    const wanted = ownedCaps.filter((c) => !stillCovered.has(c)).flatMap((c) => expansionTuples(asg.resource_type, asg.resource_id, asg.principal, c, asg.role_id === null))
    const toDelete = args.heldRelations ? wanted.filter((t) => args.heldRelations!.has(t.relation)) : wanted
    for (const c of ownedCaps.filter((x) => stillCovered.has(x))) {
      const heir = others.find((o) => o.capabilities.includes(c))!
      await tx`UPDATE role_assignments SET owned_capabilities = array_append(owned_capabilities, ${c}) WHERE id = ${heir.id} AND NOT (${c} = ANY(owned_capabilities))`
    }
    await tx`DELETE FROM role_assignments WHERE id = ${asg.id}`
    // Report on every capability the assignment conferred, including ones it did not own. A capability
    // survives if another row confers it, or if its tuples remain in FGA (a rowless legacy grant, named
    // by the capability itself).
    const goingAway = new Set(toDelete.map((t) => t.relation))
    const survivesInFga = (c: AnyRoleCapability): boolean => {
      if (!args.heldRelations) return false
      const leaves = expansionTuples(asg.resource_type, asg.resource_id, asg.principal, c, asg.role_id === null)
      return leaves.length > 0 && leaves.every((t) => args.heldRelations!.has(t.relation) && !goingAway.has(t.relation))
    }
    const kept = (asg.capabilities ?? []).filter((c) => stillCovered.has(c) || survivesInFga(c as AnyRoleCapability))
      .map((c) => ({ capability: c, via: others.find((o) => o.capabilities.includes(c))?.via ?? c }))
    // `*.access_revoked` means the principal lost a relation. If they kept everything, record
    // `role.unassigned` instead.
    const lostSomething = (asg.capabilities ?? []).some((c) => !kept.some((k) => k.capability === c))
    const action = lostSomething ? (args.auditAction ?? 'role.unassigned') : 'role.unassigned'
    if (!args.skipAudit) await auditIfEntitled(tx, args.tenant, { actor: `user:${args.actorSub}`, action, target: `${asg.resource_type}:${asg.resource_id}` })
    const o = asg.resource_type === 'page' ? await enqueueOutbox(tx, { tenantId: args.tenant.id, pageId: asg.resource_id, operation: 'upsert' }) : null
    return { resourceType: asg.resource_type, resourceId: asg.resource_id, outboxId: o, toDelete, stillCovered: kept }
  }
}

// Whether the target is a personal space or a page in one. The tenant admin's "assign anywhere" bypass
// must not apply there, or an admin could grant themselves access to a member's personal space. Drafts
// have no `page#space` tuple, so their space is read from the row.
async function inPersonalSpace(fga: OpenFgaClient, tenantId: string, resourceType: 'page' | 'space', resourceId: string): Promise<boolean> {
  let spaceId: string | null = resourceType === 'space' ? resourceId : null
  if (resourceType === 'page') {
    // one page's `space` relation, at most one tuple.
    const { tuples } = await fga.read({ object: `page:${resourceId}`, relation: 'space' })
    const user = tuples?.[0]?.key?.user
    spaceId = user?.startsWith('space:') ? user.slice('space:'.length) : null
    if (!spaceId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(resourceId)) {
      const [row] = await withTenantTx(tenantId, (sql) => sql<{ space_id: string | null }[]>`SELECT space_id FROM pages WHERE id = ${resourceId}`)
      spaceId = row?.space_id ?? null
    }
  }
  if (!spaceId) return false
  return (await checkRelation(fga, 'user:__personal_probe__', 'personal', { type: 'space', id: spaceId })) === true
}

// A personal-space target the caller cannot view gets a 404, like a nonexistent id, so its existence
// is not revealed. Callers who can view it get the ordinary 403.
async function hiddenPersonal(fga: OpenFgaClient, sub: string, tenantId: string, resourceType: 'page' | 'space', resourceId: string): Promise<boolean> {
  if (!(await inPersonalSpace(fga, tenantId, resourceType, resourceId))) return false
  return !(await check(fga, `user:${sub}`, 'view', { type: resourceType, id: resourceId }))
}

const notFound = (): Error => Object.assign(new Error('not found'), { statusCode: 404 })

export async function requireAssignmentAuthority(
  fga: OpenFgaClient,
  args: {
    sub: string; tenantId: string; resourceType: 'page' | 'space' | 'tenant'; resourceId: string; capabilities: AnyRoleCapability[]; replace?: boolean; principal?: string;
    /** The caller runs the space convergence sweep after this assignment (the assign route does). */
    sweeps?: boolean;
  },
): Promise<void> {
  const { sub, tenantId, resourceType, resourceId, capabilities } = args
  if (resourceType === 'tenant') { await requireTenantAdmin(fga, sub, tenantId); return }
  // Global admin keeps assigning anywhere except inside a personal space.
  if (await isTenantAdmin(fga, sub, tenantId) && !(await inPersonalSpace(fga, tenantId, resourceType, resourceId))) return
  // Callers have already returned 404 for nonexistent resources, so hidden personal targets must 404 too.
  const refusal = async (): Promise<Error> =>
    await hiddenPersonal(fga, sub, tenantId, resourceType, resourceId) ? notFound() : forbidden()
  if (resourceType === 'space') {
    // Same rule as built-in grants (`spaceCallMovesAdminClass`): `manage` when the call grants an
    // admin-class capability or would remove one from the target, otherwise `manageAccess`. What the
    // target holds is read from FGA, since a space creator's `manager` leaf has no row.
    //
    // Callers that run `sweepOtherSpaceRoles` afterwards (`sweeps`) count as replacing, because the
    // sweep removes the target's other roles.
    const replaces = args.replace === true || args.sweeps === true
    const targetHolds = replaces && args.principal
      ? await spaceCapsHeldBy(fga, resourceId, args.principal)
      : undefined
    const movesAdminClass = spaceCallMovesAdminClass(capabilities as readonly string[], replaces, targetHolds)
    const rel = movesAdminClass ? 'manage' : 'manageAccess'
    if (!(await check(fga, `user:${sub}`, rel, { type: 'space', id: resourceId }))) throw await refusal()
    return
  }
  // Page scope: the grant ceiling applied to the whole bundle.
  if (!(await check(fga, `user:${sub}`, 'share', { type: 'page', id: resourceId }))) throw await refusal()
  if (capabilities.some((c) => ADMIN_CLASS_ROLE_CAPS.has(c as RoleCapability))) {
    if (!(await check(fga, `user:${sub}`, 'manage', { type: 'page', id: resourceId }))) throw await refusal()
  }
}

// Tenant-admin bypass for requireListAuthority. Null when the caller is not an admin, or is an admin
// who can view the personal-space target (the ordinary gate then decides).
async function adminListPass(fga: OpenFgaClient, sub: string, tenantId: string, resourceType: 'page' | 'space', resourceId: string): Promise<{ hidden: boolean } | null> {
  if (!(await isTenantAdmin(fga, sub, tenantId))) return null
  if (!(await inPersonalSpace(fga, tenantId, resourceType, resourceId))) return { hidden: false }
  return await check(fga, `user:${sub}`, 'view', { type: resourceType, id: resourceId }) ? null : { hidden: true }
}

// Authority to list a resource's assignments. Spaces require `manageAccess`, which a custom role can
// grant without making the holder a manager. Pages require `manage`.
//
// `hidden`: a tenant admin passes for any id, including unknown ones (which list nothing). A personal
// space the admin cannot view passes with `hidden: true` and is answered the same way, so its existence
// is not revealed.
export async function requireListAuthority(
  fga: OpenFgaClient,
  args: { sub: string; tenantId: string; resourceType: 'page' | 'space' | 'tenant'; resourceId: string },
): Promise<{ hidden: boolean }> {
  const { sub, tenantId, resourceType, resourceId } = args
  if (resourceType === 'tenant') { await requireTenantAdmin(fga, sub, tenantId); return { hidden: false } }
  const adminPass = await adminListPass(fga, sub, tenantId, resourceType, resourceId)
  if (adminPass) return adminPass
  // `manageAccess` holders must be able to see what they can grant.
  const rel = resourceType === 'space' ? 'manageAccess' : 'manage'
  if (!(await check(fga, `user:${sub}`, rel, { type: resourceType, id: resourceId }))) throw forbidden()
  return { hidden: false }
}

// The display name stored on a group's existing rows, carried over on re-assign (the FGA id is a hash).
async function carriedGroupName(sql: Sql, principal: string): Promise<string | undefined> {
  if (!principal.startsWith('group:')) return undefined
  const [row] = await sql<{ group_name: string }[]>`
    SELECT group_name FROM role_assignments
    WHERE principal = ${principal} AND group_name IS NOT NULL LIMIT 1`
  return row?.group_name ?? undefined
}

// Same principal rule as validateGrant (pages.ts): a member or a group member set, never a share link,
// `user:*`, or another object type.
function validatePrincipal(principal: string): void {
  if (!/^user:[^*\s]+$/.test(principal) && !/^group:[^\s]+#member$/.test(principal)) {
    throw Object.assign(new Error('principal must be user:<sub> or group:<id>#member'), { statusCode: 400 })
  }
}

// Capabilities are validated against the role's scope vocabulary. `currentName` (PUT only) lets a role
// created before a name became reserved keep that name. Renaming to a reserved name is still refused.
function parseDefinition(body: { name?: unknown; capabilities?: unknown }, scope: RoleScope, currentName?: string): { name: string; capabilities: AnyRoleCapability[] } {
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 64) {
    throw Object.assign(new Error('name (1-64 chars) required'), { statusCode: 400 })
  }
  if (isReservedName(name) && name.toLocaleLowerCase() !== currentName?.toLocaleLowerCase()) {
    throw Object.assign(new Error('name collides with a built-in role'), { statusCode: 400, code: 'role_name_reserved' })
  }
  if (!Array.isArray(body.capabilities) || body.capabilities.length === 0) {
    throw Object.assign(new Error('capabilities (non-empty array) required'), { statusCode: 400 })
  }
  const vocabulary: readonly string[] = scope === 'tenant' ? TENANT_ROLE_CAPABILITIES : ROLE_CAPABILITIES
  const caps = [...new Set(body.capabilities)]
  for (const c of caps) {
    if (!vocabulary.includes(c as string)) {
      throw Object.assign(new Error(`unknown capability "${String(c)}" for a ${scope} role (allowed: ${vocabulary.join(', ')})`), { statusCode: 400 })
    }
  }
  return { name, capabilities: caps as AnyRoleCapability[] }
}

// Names are unique case-insensitively. Only a changed name is checked, so existing rows that differ
// only by case stay editable.
const nameTaken = () => Object.assign(new Error('a role with this name already exists'), { statusCode: 409, code: 'role_name_taken' })
async function assertNameFree(tx: Sql, name: string, self?: { id: string; name: string }): Promise<void> {
  if (self && self.name === name) return
  const dup = self
    ? await tx<{ id: string }[]>`SELECT id FROM roles WHERE lower(name) = lower(${name}) AND id != ${self.id} LIMIT 1`
    : await tx<{ id: string }[]>`SELECT id FROM roles WHERE lower(name) = lower(${name}) LIMIT 1`
  if (dup.length) throw nameTaken()
}
// Concurrent creates both pass the read above, and the UNIQUE constraint rejects the second with a 409.
const isUniqueViolation = (e: unknown): boolean => (e as { code?: string })?.code === '23505'

// A capability set as recorded in the audit log: one comma-separated string.
const capList = (caps: readonly string[]): string => [...caps].join(',')

/** Assignments per role, for the given role ids (one grouped read, bounded by the page of roles). */
async function holderCounts(sql: Sql, roleIds: string[]): Promise<Map<string, number>> {
  if (!roleIds.length) return new Map()
  const rows = await sql<{ role_id: string; n: string }[]>`
    SELECT role_id, count(*)::text AS n FROM role_assignments WHERE role_id = ANY(${roleIds}) GROUP BY role_id`
  return new Map(rows.map((r) => [r.role_id, Number(r.n)]))
}

/** How many custom roles one response may carry. */
export const ROLES_PAGE_LIMIT = 200

export interface CustomRolesPage {
  custom: { id: string; name: string; capabilities: string[]; scope: string }[]
  nextCursor: string | null
}

/**
 * The tenant's custom roles, one page at a time. Used by the admin list and both assignable-role lists.
 *
 * The cursor is the name. No tiebreaker is needed because names are unique per tenant.
 */
export async function listCustomRoles(
  db: TenantDb,
  args: { scope?: 'resource'; limit?: number; cursor?: string } = {},
): Promise<CustomRolesPage> {
  const limit = Math.min(1000, Math.max(1, args.limit ?? ROLES_PAGE_LIMIT))
  const after = args.cursor ?? null
  const rows = await db.sql<RoleRow[]>`
    SELECT id, name, capabilities, scope FROM roles
     WHERE TRUE
       ${args.scope ? db.sql`AND scope = ${args.scope}` : db.sql``}
       ${after != null ? db.sql`AND name > ${after}` : db.sql``}
     ORDER BY name
     LIMIT ${limit + 1}
  `
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  return {
    custom: page.map((r) => ({ id: r.id, name: r.name, capabilities: r.capabilities, scope: r.scope })),
    nextCursor: hasMore && last ? last.name : null,
  }
}

/** Every custom role, walking all pages. */
export async function listAllCustomRoles(db: TenantDb, scope?: 'resource'): Promise<CustomRolesPage['custom']> {
  const out: CustomRolesPage['custom'] = []
  let cursor: string | undefined
  do {
    const page: CustomRolesPage = await listCustomRoles(db, { ...(scope ? { scope } : {}), ...(cursor ? { cursor } : {}) })
    out.push(...page.custom)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return out
}

export async function rolesPlugin(app: FastifyInstance) {
  const adminGate = async (req: { user: { sub: string }; tenant: { id: string } }) => {
    // `manage_roles` or tenant admin.
    await requireRoleManager(app.fga, req.user.sub, req.tenant.id)
  }
  const writeGates = async (req: { user: { sub: string }; tenant: { id: string; plan: string } }) => {
    await adminGate(req)
    if (!resolveEntitlements(req.tenant.plan).customRoles) throw entitlementDenied('customRoles')
  }
  const requireEntitlement = (req: { tenant: { plan: string } }) => {
    if (!resolveEntitlements(req.tenant.plan).customRoles) throw entitlementDenied('customRoles')
  }

  // Shared paging parameters for the role lists.
  const paging = (q: { limit?: string; cursor?: string }) => {
    const n = Number.parseInt(q.limit ?? '', 10)
    return { ...(Number.isFinite(n) ? { limit: n } : {}), ...(q.cursor ? { cursor: q.cursor } : {}) }
  }

  // The space and page assignable-roles lists share a cursor scope.
  const ASSIGNABLE_SCOPE = 'assignable-roles'
  const assignablePaging = (q: { limit?: string; cursor?: string }, tenantId: string) => {
    const n = Number.parseInt(q.limit ?? '', 10)
    const cursor = openCursor(q.cursor, tenantId, ASSIGNABLE_SCOPE)
    return { ...(Number.isFinite(n) ? { limit: n } : {}), ...(cursor ? { cursor } : {}) }
  }

  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/admin/roles', async (req) => {
    await adminGate(req)
    const { custom, nextCursor } = await listCustomRoles(req.db, paging(req.query))
    // Assignment counts, so the UI can show what an edit or delete affects. Only on this tenant-wide
    // list, because space and page managers must not see tenant-wide counts.
    const counts = await holderCounts(req.db.sql, custom.map((r) => r.id))
    return { builtIn: BUILT_IN_ROLES, custom: custom.map((r) => ({ ...r, holderCount: counts.get(r.id) ?? 0 })), nextCursor }
  })

  app.post<{ Body: { name?: string; capabilities?: string[]; scope?: string } }>('/admin/roles', async (req, reply) => {
    await writeGates(req)
    // scope ('resource' default | 'tenant') is fixed at creation.
    const scope = req.body?.scope ?? 'resource'
    if (scope !== 'resource' && scope !== 'tenant') {
      throw Object.assign(new Error("scope must be 'resource' or 'tenant'"), { statusCode: 400 })
    }
    const def = parseDefinition(req.body ?? {}, scope)
    const id = randomUUID()
    await req.db.tx(async (tx) => {
      await assertNameFree(tx, def.name)
      // a new role has no assignments, so it grants nothing yet. Authority is
      // checked on assign and when an edit re-expands existing assignments.
      await tx`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${id}, ${req.tenant.id}, ${def.name}, ${def.capabilities as string[]}, ${scope})`
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'role.created', target: `role:${id}`,
        changes: { role_name: { from: null, to: def.name }, role_capabilities: { from: null, to: capList(def.capabilities) } },
      })
    }).catch((e: unknown) => { throw isUniqueViolation(e) ? nameTaken() : e })
    return reply.code(201).send({ id, name: def.name, capabilities: def.capabilities, scope })
  })

  app.put<{ Params: { roleId: string }; Body: { name?: string; capabilities?: string[] } }>(
    '/admin/roles/:roleId', async (req) => {
      await adminGate(req)
      // Validate against the stored scope, which is immutable. Re-read with a lock inside the tx.
      const [scopeRow] = await req.db.sql<{ scope: RoleScope; name: string; capabilities: string[] }[]>`SELECT scope, name, capabilities FROM roles WHERE id = ${req.params.roleId}`
      if (!scopeRow) throw Object.assign(new Error('not found'), { statusCode: 404 })
      const def = parseDefinition(req.body ?? {}, scopeRow.scope, scopeRow.name)
      // Removing capabilities is allowed on every plan, so a downgrade cannot lock in granted power.
      // Adding capabilities or renaming requires the entitlement.
      const onlyRemoves = def.name === scopeRow.name && def.capabilities.every((c) => scopeRow.capabilities.includes(c))
      if (!onlyRemoves) requireEntitlement(req)
      // A capability edit re-expands every existing assignment. Assignments are locked FOR UPDATE (so a
      // concurrent unassign serializes), and FGA writes run last in the transaction. Search reindexing
      // goes through the outbox.
      interface AsgRow { id: string; resource_type: 'page' | 'space' | 'tenant'; resource_id: string; principal: string; owned_capabilities: string[] }
      const pageIds: string[] = []
      const spaceIds: string[] = []
      const outboxIds: string[] = []
      await req.db.tx(async (tx) => {
        const [row] = await tx<{ id: string; name: string; capabilities: string[] }[]>`
          SELECT id, name, capabilities FROM roles WHERE id = ${req.params.roleId} FOR UPDATE`
        if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
        await assertNameFree(tx, def.name, { id: row.id, name: row.name })

        const before = new Set(row.capabilities as AnyRoleCapability[])
        const after = new Set(def.capabilities)
        const added = def.capabilities.filter((c) => !before.has(c))
        const removed = (row.capabilities as AnyRoleCapability[]).filter((c) => !after.has(c))

        const toWrite: { user: string; relation: string; object: string }[] = []
        const toDelete: { user: string; relation: string; object: string }[] = []
        if (added.length || removed.length) {
          const assignments = await tx<AsgRow[]>`
            SELECT id, resource_type, resource_id, principal, owned_capabilities
            FROM role_assignments WHERE role_id = ${row.id} FOR UPDATE`
          // Every added capability must be expressible at every assigned scope before anything is written.
          for (const a of assignments) for (const c of added) expansionTuples(a.resource_type, a.resource_id, a.principal, c)
          // The caller must also be allowed to grant each added capability at every assigned resource.
          // Otherwise `manage_roles` could be used to escalate on resources the caller does not manage.
          // One refusal rejects the whole edit.
          for (const a of assignments) {
            if (!added.length) break
            await requireAssignmentAuthority(app.fga, {
              sub: req.user.sub, tenantId: req.tenant.id,
              resourceType: a.resource_type, resourceId: a.resource_id, capabilities: added,
            })
          }

          for (const a of assignments) {
            // Tenant assignments need no reindex.
            if (a.resource_type === 'page') pageIds.push(a.resource_id)
            else if (a.resource_type === 'space') spaceIds.push(a.resource_id)
            // Ownership is decided as in assign: tuples that already exist are not owned.
            if (added.length) {
              // one principal on one object, so at most one tuple per relation (~15).
              const { tuples: existingTuples } = await app.fga.read({ user: a.principal, object: `${a.resource_type}:${a.resource_id}` })
              const existing = new Set((existingTuples ?? []).map((t: Tuple) => `${t.key?.relation}|${t.key?.user}`))
              const ownedAdd: AnyRoleCapability[] = []
              for (const c of added) {
                const tuples = expansionTuples(a.resource_type, a.resource_id, a.principal, c)
                const missing = tuples.filter((t) => !existing.has(`${t.relation}|${t.user}`))
                toWrite.push(...missing)
                if (missing.length === tuples.length) ownedAdd.push(c)
              }
              for (const c of ownedAdd) {
                await tx`UPDATE role_assignments SET owned_capabilities = array_append(owned_capabilities, ${c})
                         WHERE id = ${a.id} AND NOT (${c} = ANY(owned_capabilities))`
              }
            }
            // Removed capabilities: delete an owned tuple only if no other assignment of this principal
            // on this resource still covers it.
            for (const c of removed) {
              if (!a.owned_capabilities.includes(c)) continue
              // LEFT JOIN so built-in grants of the same capability count as covering it.
              const covering = await tx<{ id: string }[]>`
                SELECT a2.id FROM role_assignments a2 LEFT JOIN roles r2 ON r2.id = a2.role_id
                WHERE a2.id != ${a.id} AND a2.resource_type = ${a.resource_type} AND a2.resource_id = ${a.resource_id}
                  AND a2.principal = ${a.principal} AND ${c} = ANY(COALESCE(r2.capabilities, ARRAY[a2.builtin_capability]))
                FOR UPDATE OF a2`
              if (covering.length) {
                // Transfer ownership to the covering assignment, as unassign does.
                await tx`UPDATE role_assignments SET owned_capabilities = array_append(owned_capabilities, ${c})
                         WHERE id = ${covering[0]!.id} AND NOT (${c} = ANY(owned_capabilities))`
              } else {
                toDelete.push(...expansionTuples(a.resource_type, a.resource_id, a.principal, c))
              }
              await tx`UPDATE role_assignments SET owned_capabilities = array_remove(owned_capabilities, ${c}) WHERE id = ${a.id}`
            }
          }
          for (const pid of pageIds) {
            outboxIds.push(await enqueueOutbox(tx, { tenantId: req.tenant.id, pageId: pid, operation: 'upsert' }))
          }
        }

        await tx`UPDATE roles SET name = ${def.name}, capabilities = ${def.capabilities as string[]}, updated_at = now() WHERE id = ${req.params.roleId}`
        // Record only what changed.
        const changes: AuditChanges = {
          ...(row.name !== def.name ? { role_name: { from: row.name, to: def.name } } : {}),
          ...(added.length || removed.length ? { role_capabilities: { from: capList(row.capabilities), to: capList(def.capabilities) } } : {}),
        }
        await auditIfEntitled(tx, req.tenant, {
          actor: `user:${req.user.sub}`, action: 'role.updated', target: `role:${req.params.roleId}`,
          ...(Object.keys(changes).length ? { changes } : {}),
        })
        if (toWrite.length) await writeTuples(app.fga, toWrite)
        if (toDelete.length) await deleteTuples(app.fga, toDelete)
      }).catch((e: unknown) => { throw isUniqueViolation(e) ? nameTaken() : e })
      outboxIds.forEach((oid, i) => processOutboxAsync(app.searchDriver, oid, { tenantId: req.tenant.id, pageId: pageIds[i]!, operation: 'upsert' }))
      for (const sid of new Set(spaceIds)) await reindexPublishedPages(req.db, app.searchDriver, req.tenant.id, sid)
      return { id: req.params.roleId, name: def.name, capabilities: def.capabilities }
    })

  // ---- Assignments ----

  // Upper bound on one response. Clients do not paginate, so this caps response size and FGA checks.
  const ASSIGNMENTS_PAGE_LIMIT = 500

  app.get<{ Querystring: { resourceType?: string; resourceId?: string } }>('/admin/roles/assignments', async (req) => {
    const { resourceType, resourceId } = req.query
    if ((resourceType !== 'page' && resourceType !== 'space' && resourceType !== 'tenant') || !resourceId) {
      throw Object.assign(new Error('resourceType (page|space|tenant) and resourceId required'), { statusCode: 400 })
    }
    // Tenant scope only answers for the caller's own tenant.
    if (resourceType === 'tenant' && resourceId !== req.tenant.id) {
      throw Object.assign(new Error('not found'), { statusCode: 404 })
    }
    // Space and page managers may list their own resource, while tenant scope is admin-only. A hidden
    // personal-space target lists nothing, like an unknown id.
    if ((await requireListAuthority(app.fga, { sub: req.user.sub, tenantId: req.tenant.id, resourceType, resourceId })).hidden) return []
    // Built-in grants (`role_id IS NULL`) are included only at tenant scope. At space and page scope
    // the access listing already shows them.
    const rows = await req.db.sql<{ id: string; role_id: string | null; name: string; builtin: string | null; principal: string; origin: string }[]>`
      SELECT a.id, a.role_id, COALESCE(r.name, a.builtin_capability) AS name, a.builtin_capability AS builtin, a.principal, a.origin
      FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.resource_type = ${resourceType} AND a.resource_id = ${resourceId}
        AND (a.role_id IS NOT NULL OR ${resourceType === 'tenant'})
      -- Assignments grow as principal x resource, the fastest of every list, and four screens read
      -- this one route. The bound also caps the AUTHORIZATION work below: every row resolves a name and
      -- asks whether it is revocable and changeable.
      ORDER BY name, a.principal, a.id
      LIMIT ${ASSIGNMENTS_PAGE_LIMIT}`
    // Display names for user principals. Only subs already on this authorized list are resolved, so
    // this is not an arbitrary lookup. Unknown subs resolve to null.
    const userSubs = rows.filter((r) => r.principal.startsWith('user:')).map((r) => r.principal.slice(5))
    const names = userSubs.length ? await resolveAuthorIdentities(req.db, userSubs) : new Map()
    // Group ids are one-way hashes, so resolve them to names server-side, as listSpaceAccess does. Groups
    // no member belongs to any more get no name and remain revocable.
    const hasGroups = rows.some((r) => r.principal.startsWith('group:'))
    const byId = groupNameByFgaId(req.tenant.id, hasGroups ? await knownGroupNames(req.db) : [])
    // Names that were typed but not yet seen from the IdP are marked unconfirmed.
    const confirmed = hasGroups ? await confirmedGroupNames(req.db) : new Set<string>()
    return rows.map((r) => {
      const groupName = resolveGroupName(r.principal, byId)
      return {
        id: r.id, roleId: r.role_id, roleName: r.name, principal: r.principal,
        // Lets the client tell a built-in from a custom role with the same name.
        ...(r.builtin ? { builtin: r.builtin } : {}),
        ...(r.principal.startsWith('user:') ? { displayName: names.get(r.principal.slice(5))?.displayName ?? null } : {}),
        ...(groupName ? { groupName } : {}),
        ...(groupName && !confirmed.has(groupName) ? { groupUnconfirmed: true } : {}),
        ...(r.origin === 'mapping' ? { managed: true } : {}),
      }
    })
  })

  // Role definitions for the in-space assignment picker. Gated by `requireListAuthority`, which at
  // space scope requires `manageAccess` (held by space managers and some custom roles). Returns only
  // roles assignable at a resource: built-ins and custom resource-scope roles.
  app.get<{ Params: { spaceId: string }; Querystring: { limit?: string; cursor?: string } }>('/spaces/:spaceId/assignable-roles', async (req) => {
    await requireListAuthority(app.fga, { sub: req.user.sub, tenantId: req.tenant.id, resourceType: 'space', resourceId: req.params.spaceId })
    const { custom, nextCursor } = await listCustomRoles(req.db, { scope: 'resource', ...assignablePaging(req.query, req.tenant.id) })
    return { builtIn: BUILT_IN_ROLES, custom, nextCursor: sealNext(nextCursor, req.tenant.id, ASSIGNABLE_SCOPE) }
  })

  // Page version of the assignable-roles list, for page-only managers (the space endpoint requires
  // `manageAccess` on the space). Gated on page `manage`, narrower than the `share` needed to assign,
  // because role definitions are tenant-wide. The response does not depend on whether the page exists.
  app.get<{ Params: { pageId: string }; Querystring: { limit?: string; cursor?: string } }>('/pages/:pageId/assignable-roles', async (req) => {
    await requireListAuthority(app.fga, { sub: req.user.sub, tenantId: req.tenant.id, resourceType: 'page', resourceId: req.params.pageId })
    const { custom, nextCursor } = await listCustomRoles(req.db, { scope: 'resource', ...assignablePaging(req.query, req.tenant.id) })
    // Omit roles with space-only capabilities (`manageAccess`), which would be rejected at page scope.
    const pageable = custom.filter((r) => r.capabilities.every((c) => PAGE_CAP_RELATION[c as RoleCapability] !== undefined))
    return { builtIn: BUILT_IN_ROLES, custom: pageable, nextCursor: sealNext(nextCursor, req.tenant.id, ASSIGNABLE_SCOPE) }
  })

  app.post<{ Params: { roleId: string }; Body: { resourceType?: string; resourceId?: string; principal?: string; groupName?: string; replace?: boolean } }>(
    '/admin/roles/:roleId/assignments', async (req, reply) => {
      const { resourceType, resourceId, groupName } = req.body ?? {}
      // Groups are passed by name, and the server derives the hashed FGA id.
      const principal = typeof groupName === 'string' && groupName.trim()
        ? groupGrantee(req.tenant.id, groupName.trim())
        : req.body?.principal
      if ((resourceType !== 'page' && resourceType !== 'space' && resourceType !== 'tenant') || !resourceId || !principal) {
        throw Object.assign(new Error('resourceType (page|space|tenant), resourceId, and principal or groupName required'), { statusCode: 400 })
      }
      validatePrincipal(principal)
      // The entitlement check reveals nothing about resources, so it can run first.
      requireEntitlement(req)
      const [role] = await req.db.sql<RoleRow[]>`SELECT id, name, capabilities, scope, created_at, updated_at FROM roles WHERE id = ${req.params.roleId}`
      if (!role) throw Object.assign(new Error('not found'), { statusCode: 404 })
      // A role can only be assigned at its own scope.
      if ((role.scope === 'tenant') !== (resourceType === 'tenant')) {
        throw Object.assign(new Error(`a ${role.scope} role cannot be assigned at ${resourceType} scope`), { statusCode: 400 })
      }
      // Bind the target to the caller's tenant (404 otherwise). FGA writes bypass RLS, so tenant scope
      // must compare ids explicitly. Pages and spaces are bound by the RLS-scoped SELECT.
      if (resourceType === 'tenant') {
        if (resourceId !== req.tenant.id) throw Object.assign(new Error('not found'), { statusCode: 404 })
      } else {
        const exists = resourceType === 'page'
          ? await req.db.sql<{ id: string }[]>`SELECT id FROM pages WHERE id = ${resourceId} AND deleted_at IS NULL`
          : await req.db.sql<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${resourceId}`
        if (!exists.length) throw Object.assign(new Error('not found'), { statusCode: 404 })
      }
      const caps = role.capabilities as AnyRoleCapability[]
      // Authority on the target, checked after the existence check so unknown ids get 404 before any 403.
      await requireAssignmentAuthority(app.fga, { sub: req.user.sub, tenantId: req.tenant.id, resourceType, resourceId, capabilities: caps, replace: req.body?.replace === true, principal, sweeps: true })
      // Checked after existence and authority, so those errors take precedence.
      await assertGranteeIsMember(req.db, principal)
      // At space scope each principal holds one role. A mapping-owned role blocks a manual assignment
      // (409). After writing, the principal's other manual roles are swept.
      if (resourceType === 'space') {
        const { assertNoMachineSpaceRole, assertManagerReplacementConfirmed } = await import('./spaces.js')
        await assertNoMachineSpaceRole(req.db, { spaceId: resourceId, principal, keep: { roleId: role.id } })
        // A custom role never includes `manage`, so replacing a manager's role needs confirmation.
        await assertManagerReplacementConfirmed(req.db, app.fga, {
          spaceId: resourceId, principal, keepCaps: caps as string[], replace: req.body?.replace === true,
        })
      }
      const id = await assignRoleInTx(req.db, app.fga, app.searchDriver, {
        tenant: req.tenant, roleId: role.id, capabilities: caps, resourceType, resourceId, principal,
        actorSub: req.user.sub, origin: 'manual',
        // Keep the group's display name, including across a replacement that arrives by principal.
        groupName: (typeof groupName === 'string' && groupName.trim()) || await carriedGroupName(req.db.sql, principal),
      })
      if (resourceType === 'space') {
        const { sweepOtherSpaceRoles } = await import('./spaces.js')
        await sweepOtherSpaceRoles(req.db, app.fga, app.searchDriver, {
          spaceId: resourceId, tenantId: req.tenant.id, userId: req.user.sub, principal,
          keep: { roleId: role.id }, keepCaps: caps as string[], plan: req.tenant.plan, replaceManage: req.body?.replace === true,
        })
      }
      // At tenant scope, too, each principal holds one role. The new role is written first and the
      // other manual tenant assignments are removed afterwards, so the principal is never left with
      // nothing. Existing duplicates are cleaned up on the next assignment, with no bulk migration.
      if (resourceType === 'tenant') {
        const others = await req.db.sql<{ id: string }[]>`
          SELECT id FROM role_assignments
          WHERE resource_type = 'tenant' AND resource_id = ${resourceId} AND principal = ${principal}
            AND origin = 'manual' AND id <> ${id}`
        for (const o of others) {
          await unassignRoleInTx(req.db, app.fga, app.searchDriver, { tenant: req.tenant, assignmentId: o.id, actorSub: req.user.sub })
        }
      }
      // Re-read owned_capabilities for the response.
      const [saved] = await req.db.sql<{ owned_capabilities: string[] }[]>`SELECT owned_capabilities FROM role_assignments WHERE id = ${id}`
      return reply.code(201).send({ id, roleId: role.id, resourceType, resourceId, principal, ownedCapabilities: saved?.owned_capabilities ?? [] })
    })

  app.delete<{ Params: { assignmentId: string } }>('/admin/roles/assignments/:assignmentId', async (req, reply) => {
    // Unassign uses the same per-scope authority as assign. The resource and role of an assignment are
    // immutable, so checking against this pre-read is safe. No entitlement check: a downgraded tenant
    // must still be able to revoke. LEFT JOIN because built-in grants have no roles row.
    const [pre] = await req.db.sql<{ resource_type: 'page' | 'space' | 'tenant'; resource_id: string; capabilities: AnyRoleCapability[]; origin: string }[]>`
      SELECT a.resource_type, a.resource_id, COALESCE(r.capabilities, ARRAY[a.builtin_capability]) AS capabilities, a.origin
      FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id WHERE a.id = ${req.params.assignmentId}`
    if (!pre) throw Object.assign(new Error('not found'), { statusCode: 404 })
    // Mapping-owned assignments are removed by deleting the mapping.
    if (pre.origin === 'mapping') {
      throw Object.assign(new Error('managed by a group mapping — delete the mapping instead'), { statusCode: 409 })
    }
    await requireAssignmentAuthority(app.fga, { sub: req.user.sub, tenantId: req.tenant.id, resourceType: pre.resource_type, resourceId: pre.resource_id, capabilities: pre.capabilities as AnyRoleCapability[] })
    const gone = await unassignRoleInTx(req.db, app.fga, app.searchDriver, { tenant: req.tenant, assignmentId: req.params.assignmentId, actorSub: req.user.sub })
    if (!gone.deleted) throw Object.assign(new Error('not found'), { statusCode: 404 })
    // 200 with coverage, so the client can say what still grants the capability. At page scope role
    // names are only included for callers with `manage`.
    const mayName = pre.resource_type !== 'page'
      || await check(app.fga, `user:${req.user.sub}`, 'manage', { type: 'page', id: pre.resource_id })
    return reply.code(200).send({ removed: true, stillCovered: redactCoverage(gone.stillCovered, mayName) })
  })

  // Grant a tenant tier (admin or member) to a group, as a built-in assignment. No entitlement needed.
  // Groups only: a person's tier lives on their members row. Requires tenant admin (`manageRoles` is not enough),
  // so a role manager cannot make their own group admin.
  app.post<{ Body: { capability?: string; groupName?: string; principal?: string } }>(
    '/admin/roles/tenant-tier-assignments', async (req, reply) => {
      const cap = req.body?.capability
      if (cap !== 'admin' && cap !== 'member') {
        throw Object.assign(new Error('capability (admin|member) required'), { statusCode: 400 })
      }
      // Prefer the group name. A principal id from the assignment listing is also accepted.
      const principal = typeof req.body?.groupName === 'string' && req.body.groupName.trim()
        ? groupGrantee(req.tenant.id, req.body.groupName.trim())
        : req.body?.principal
      if (!principal) throw Object.assign(new Error('groupName or principal required'), { statusCode: 400 })
      validatePrincipal(principal)
      if (!principal.startsWith('group:')) {
        throw Object.assign(new Error("a person's tier lives on their member row — this path grants tiers to groups"), { statusCode: 400 })
      }
      await requireAssignmentAuthority(app.fga, { sub: req.user.sub, tenantId: req.tenant.id, resourceType: 'tenant', resourceId: req.tenant.id, capabilities: [cap as AnyRoleCapability] })
      const id = await assignRoleInTx(req.db, app.fga, app.searchDriver, {
        tenant: req.tenant, roleId: null, builtinCapability: cap, capabilities: [cap as AnyRoleCapability],
        resourceType: 'tenant', resourceId: req.tenant.id, principal, actorSub: req.user.sub, origin: 'manual',
        groupName: (typeof req.body?.groupName === 'string' && req.body.groupName.trim()) || await carriedGroupName(req.db.sql, principal),
        onDuplicate: 'ignore',
      })
      // One role per tenant principal, converged as in the custom-role POST.
      const others = await req.db.sql<{ id: string }[]>`
        SELECT id FROM role_assignments
        WHERE resource_type = 'tenant' AND resource_id = ${req.tenant.id} AND principal = ${principal}
          AND origin = 'manual' AND id <> ${id}`
      for (const o of others) {
        await unassignRoleInTx(req.db, app.fga, app.searchDriver, { tenant: req.tenant, assignmentId: o.id, actorSub: req.user.sub })
      }
      return reply.code(201).send({ id, builtin: cap, resourceType: 'tenant', resourceId: req.tenant.id, principal })
    })

  // Delete a role. If it has holders, the caller chooses what happens to them:
  //   - `?holders=remove`: revoke every assignment (capabilities granted elsewhere are kept).
  //   - `?moveTo=<roleId>`: reassign every holder to another role of the same scope, then revoke.
  // Without either, a role with holders returns 409 with the count.
  //
  // Removing needs only role management and no entitlement. Moving grants the target role everywhere,
  // so it requires the entitlement and assignment authority at every place before anything is written.
  app.delete<{ Params: { roleId: string }; Querystring: { holders?: string; moveTo?: string } }>('/admin/roles/:roleId', async (req, reply) => {
    await adminGate(req)
    const { holders, moveTo } = req.query
    if (holders !== undefined && holders !== 'remove') {
      throw Object.assign(new Error("holders must be 'remove'"), { statusCode: 400 })
    }
    if (holders !== undefined && moveTo !== undefined) {
      throw Object.assign(new Error('pass holders=remove or moveTo, not both'), { statusCode: 400 })
    }
    const [role] = await req.db.sql<{ id: string; scope: RoleScope }[]>`SELECT id, scope FROM roles WHERE id = ${req.params.roleId}`
    if (!role) throw Object.assign(new Error('not found'), { statusCode: 404 })
    interface HolderRow { id: string; resource_type: 'page' | 'space' | 'tenant'; resource_id: string; principal: string; group_name: string | null }
    const asgs = await req.db.sql<HolderRow[]>`
      SELECT id, resource_type, resource_id, principal, group_name FROM role_assignments WHERE role_id = ${role.id} ORDER BY id`
    if (asgs.length && holders === undefined && moveTo === undefined) {
      return problem(reply, 409, 'role_has_holders', 'Conflict', { statusCode: 409, holderCount: asgs.length, message: 'role has live assignments: pass holders=remove or moveTo=<roleId>, or unassign first' })
    }
    if (moveTo !== undefined) requireEntitlement(req)
    if (moveTo !== undefined && asgs.length) {
      const [target] = await req.db.sql<{ id: string; scope: RoleScope; capabilities: string[] }[]>`
        SELECT id, scope, capabilities FROM roles WHERE id = ${moveTo}`
      // RLS scopes the read, so another tenant's role id is a 404.
      if (!target) throw Object.assign(new Error('not found'), { statusCode: 404 })
      if (target.id === role.id) throw Object.assign(new Error('cannot move holders to the role being deleted'), { statusCode: 400 })
      if (target.scope !== role.scope) {
        throw Object.assign(new Error(`a ${target.scope} role cannot take the holders of a ${role.scope} role`), { statusCode: 400 })
      }
      const caps = target.capabilities as AnyRoleCapability[]
      // Validate every target and check authority before the first write, so a refusal changes nothing.
      for (const a of asgs) for (const c of caps) expansionTuples(a.resource_type, a.resource_id, a.principal, c)
      for (const a of asgs) {
        await requireAssignmentAuthority(app.fga, {
          sub: req.user.sub, tenantId: req.tenant.id, resourceType: a.resource_type, resourceId: a.resource_id, capabilities: caps,
        })
      }
      for (const a of asgs) {
        await assignRoleInTx(req.db, app.fga, app.searchDriver, {
          tenant: req.tenant, roleId: target.id, capabilities: caps, resourceType: a.resource_type, resourceId: a.resource_id,
          principal: a.principal, actorSub: req.user.sub, origin: 'manual', onDuplicate: 'ignore',
          ...(a.group_name ? { groupName: a.group_name } : {}),
        })
        await unassignRoleInTx(req.db, app.fga, app.searchDriver, { tenant: req.tenant, assignmentId: a.id, actorSub: req.user.sub })
      }
    } else if (holders === 'remove') {
      for (const a of asgs) {
        await unassignRoleInTx(req.db, app.fga, app.searchDriver, { tenant: req.tenant, assignmentId: a.id, actorSub: req.user.sub })
      }
    }
    await req.db.tx(async (tx) => {
      const [row] = await tx<{ id: string; name: string; capabilities: string[] }[]>`SELECT id, name, capabilities FROM roles WHERE id = ${role.id} FOR UPDATE`
      if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
      // Assignment rows cascade with the role but their FGA tuples would not, so refuse if one was
      // added since the sweep above.
      const [{ count }] = await tx<[{ count: string }]>`
        SELECT count(*)::text AS count FROM role_assignments WHERE role_id = ${role.id}`
      if (Number(count) > 0) {
        throw Object.assign(new Error('role has live assignments: unassign first'), { statusCode: 409, code: 'role_has_holders' })
      }
      await tx`DELETE FROM roles WHERE id = ${role.id}`
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'role.deleted', target: `role:${role.id}`,
        changes: { role_name: { from: row.name, to: null }, role_capabilities: { from: capList(row.capabilities), to: null } },
      })
    })
    return reply.code(204).send()
  })

  // ---- Tenant-wide member defaults (admin only, no entitlement) ----
  // The member `createSpaces` toggle is the `tenant#space_creator@tenant#member` tuple. When it is absent only
  // admins can create spaces. It targets this tenant's members, because `user:*` would match
  // every authenticated user. The object is always the caller's own tenant.
  const MEMBERS_CREATOR = (tenantId: string) => ({ user: `tenant:${tenantId}#member`, relation: 'space_creator', object: `tenant:${tenantId}` })
  // Same for API key issuance. Not seeded at provisioning, so new tenants start admin-only.
  const MEMBERS_API_KEY_ISSUER = (tenantId: string) => ({ user: `tenant:${tenantId}#member`, relation: 'api_key_issue', object: `tenant:${tenantId}` })

  app.get('/admin/roles/tenant-defaults', async (req) => {
    await adminGate(req)
    // one subject (the tenant's member set) on one object, bounded by the relation count.
    const { tuples } = await app.fga.read({ user: `tenant:${req.tenant.id}#member`, object: `tenant:${req.tenant.id}` })
    const has = (relation: string) => (tuples ?? []).some((t: Tuple) => t.key?.relation === relation)
    return {
      member: { createSpaces: has('space_creator'), issueApiKeys: has('api_key_issue') },
      // Always granted to admins by the model, so shown as locked on.
      admin: { createSpaces: true, issueApiKeys: true, locked: true },
    }
  })

  // PATCH because both fields are optional. PUT is a deprecated alias.
  type TenantDefaultsBody = { Body: { memberCreateSpaces?: boolean; memberIssueApiKeys?: boolean } }
  const patchTenantDefaults = async (req: FastifyRequest<TenantDefaultsBody>, reply: FastifyReply) => {
    await adminGate(req) // no customRoles entitlement needed
    // Two independent optional toggles, at least one of which must be present.
    const wantCreate = req.body?.memberCreateSpaces
    const wantIssue = req.body?.memberIssueApiKeys
    for (const v of [wantCreate, wantIssue]) {
      if (v !== undefined && typeof v !== 'boolean') return problemFromLegacy(reply, 400, 'memberCreateSpaces / memberIssueApiKeys must be booleans')
    }
    if (wantCreate === undefined && wantIssue === undefined) {
      return problemFromLegacy(reply, 400, 'memberCreateSpaces or memberIssueApiKeys (boolean) required')
    }
    // one subject (the tenant's member set) on one object, bounded by the relation count.
    const { tuples } = await app.fga.read({ user: `tenant:${req.tenant.id}#member`, object: `tenant:${req.tenant.id}` })
    const has = (relation: string) => (tuples ?? []).some((t: Tuple) => t.key?.relation === relation)
    const hadCreate = has('space_creator')
    const hadIssue = has('api_key_issue')
    await req.db.tx(async (tx) => {
      await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'role.default_preset_changed', target: `tenant:${req.tenant.id}` })
      // Idempotent. FGA goes last so a write failure rolls back the audit entry.
      const add: { user: string; relation: string; object: string }[] = []
      const del: { user: string; relation: string; object: string }[] = []
      if (wantCreate === true && !hadCreate) add.push(MEMBERS_CREATOR(req.tenant.id))
      if (wantCreate === false && hadCreate) del.push(MEMBERS_CREATOR(req.tenant.id))
      if (wantIssue === true && !hadIssue) add.push(MEMBERS_API_KEY_ISSUER(req.tenant.id))
      if (wantIssue === false && hadIssue) del.push(MEMBERS_API_KEY_ISSUER(req.tenant.id))
      if (add.length) await writeTuples(app.fga, add)
      if (del.length) await deleteTuples(app.fga, del)
    })
    return {
      member: { createSpaces: wantCreate ?? hadCreate, issueApiKeys: wantIssue ?? hadIssue },
      admin: { createSpaces: true, issueApiKeys: true, locked: true },
    }
  }
  app.patch<TenantDefaultsBody>('/admin/roles/tenant-defaults', patchTenantDefaults)
  app.put<TenantDefaultsBody>('/admin/roles/tenant-defaults', { preHandler: deprecatedAlias() }, patchTenantDefaults)

  // ---- Removed: group mappings ----
  // Group mappings duplicated plain group role assignments and were removed. Existing mappings were
  // converted to manual assignments by migrations 098 and 103. The routes return 410 so old clients
  // get a clear error instead of a 404.
  const mappingRetired = (): never => {
    throw Object.assign(new Error('group mappings are retired — assign the role to the group in tenant settings, or on the space Members tab'), {
      statusCode: 410, code: 'mapping_retired',
    })
  }
  app.post('/admin/roles/mappings', async () => mappingRetired())
  app.get('/admin/roles/mappings', async () => mappingRetired())
  app.delete('/admin/roles/mappings/:mappingId', async () => mappingRetired())
}
