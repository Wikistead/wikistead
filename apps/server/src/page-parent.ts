// `page#parent` in OpenFGA carries a folder's privacy and grants to the pages inside it. It must equal
// `pages.parent_id`. Everything that re-points or removes a parent goes through this module.
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import {
  FGA_WRITE_CHUNK, deleteTuples, isAlreadyConverged, readObjectTuples, readUserTuplesByType, replaceTuples, writeTuples,
} from '@wikistead/authz'
import { auditIfEntitled } from './audit/sink.js'
import { enqueueOutbox, processOutboxAsync } from './search/index.js'
import type { SearchDriver } from './search/index.js'
import type { TenantDb } from './db/index.js'

// Private pages cut space-inherited access, leaving only direct grants. The marker is a pair because
// OpenFGA's `user:*` matches only user principals: without `share_link:*` a space-link guest would
// still read the page through the space. Both are always written and deleted together, so readers
// check `user:*` alone.
export const PRIVATE_MARKERS = (pageId: string) => [
  { user: 'user:*', relation: 'private', object: `page:${pageId}` },
  { user: 'share_link:*', relation: 'private', object: `page:${pageId}` },
]
export const PUBLIC_GRANT = (pageId: string) => ({ user: 'user:*', relation: 'view_base', object: `page:${pageId}` })

// Grant leaves that cascade to children (each feeds an `X_from_parent` in model.fga), with the
// capability an assignment records for each.
export const CASCADING_LEAF_CAPABILITY = {
  manage_direct: 'manage', delete_direct: 'delete', share_direct: 'share', settings_direct: 'settings',
  edit_direct: 'edit', publish_direct: 'publish', view_direct: 'view', comment_direct: 'comment',
} as const
export const PARENT_CASCADING_LEAVES = Object.keys(CASCADING_LEAF_CAPABILITY) as (keyof typeof CASCADING_LEAF_CAPABILITY)[]

// Any user matches `private` exactly when the page or an ancestor is private, so a placeholder subject
// reads effective privacy.
const PRIVATE_PROBE = 'user:__effective_private_probe__'

/** Is the page private, by its own marker or a folder's? */
export async function isEffectivelyPrivate(fga: OpenFgaClient, pageId: string): Promise<boolean> {
  // The raw client: `checkRelation` ANDs the ambient scope restriction, whose `false` would read as
  // "not private" here. A missing answer counts as private.
  const { allowed } = await fga.check({ user: PRIVATE_PROBE, relation: 'private', object: `page:${pageId}` })
  return allowed !== false
}

/** Write the marker pair one by one, so a page that already holds half of it gets the other half. */
export async function writePrivateMarkers(fga: OpenFgaClient, pageId: string): Promise<void> {
  for (const marker of PRIVATE_MARKERS(pageId)) {
    await writeTuples(fga, [marker]).catch((e) => { if (!isAlreadyConverged(e)) throw e })
  }
}

/** Is the page published to the web in its own right (not through a public space)? */
export async function hasPublicGrant(fga: OpenFgaClient, pageId: string): Promise<boolean> {
  // view_base accepts only user:* directly (model.fga), at most one tuple exists.
  const { tuples } = await fga.read({ object: `page:${pageId}`, relation: 'view_base' })
  return (tuples ?? []).some(({ key }) => key?.relation === 'view_base' && key.user === 'user:*')
}

/** Remove a page's public grant. Returns whether there was one. */
export async function stripPublicGrant(fga: OpenFgaClient, pageId: string): Promise<boolean> {
  let removed = true
  await deleteTuples(fga, [PUBLIC_GRANT(pageId)]).catch((e) => { if (!isAlreadyConverged(e)) throw e; removed = false })
  return removed
}

/** The parents OpenFGA holds for a page. More than one, or one that differs from the row, is stale. */
export async function fgaParentsOf(fga: OpenFgaClient, pageId: string): Promise<string[]> {
  return (await readObjectTuples(fga, `page:${pageId}`))
    .filter((t) => t.relation === 'parent')
    .map((t) => t.user.slice('page:'.length))
}

/**
 * Make `page#parent` equal `parentId`: remove every other parent and add this one, in one OpenFGA write
 * (all or nothing). Call it as the last step of the transaction that settles `pages.parent_id`, under
 * the space's move lock. It reads what is there, so repeating a half-finished move repairs it. Parents in
 * `keep` stay (the repair script leaves the ones it only reports).
 */
export async function reconcilePageParent(fga: OpenFgaClient, pageId: string, parentId: string | null, keep: readonly string[] = []): Promise<void> {
  const current = await fgaParentsOf(fga, pageId)
  const tuple = (parent: string) => ({ user: `page:${parent}`, relation: 'parent', object: `page:${pageId}` })
  const deletes = current.filter((p) => p !== parentId && !keep.includes(p)).map(tuple)
  const writes = parentId && !current.includes(parentId) ? [tuple(parentId)] : []
  if (deletes.length === 0 && writes.length === 0) return
  // One write takes at most FGA_WRITE_CHUNK tuples. The removals that do not fit go first.
  while (deletes.length + writes.length > FGA_WRITE_CHUNK) await deleteTuples(fga, deletes.splice(0, FGA_WRITE_CHUNK))
  await replaceTuples(fga, { deletes, writes })
}

/** Serialise structural changes per space. Several spaces are locked in one order to avoid deadlock. */
export async function lockPageTree(tx: Sql, spaceIds: string[]): Promise<void> {
  for (const s of [...new Set(spaceIds)].sort()) await tx`SELECT pg_advisory_xact_lock(hashtext(${`page-move:${s}`})::bigint)`
}

// `starts` and every ancestor OpenFGA holds above them.
async function fgaSelfAndAncestors(fga: OpenFgaClient, starts: string[]): Promise<string[]> {
  const seen = new Set<string>(starts)
  const queue = [...starts]
  while (queue.length) {
    for (const parent of await fgaParentsOf(fga, queue.shift()!)) {
      if (!seen.has(parent)) { seen.add(parent); queue.push(parent) }
    }
  }
  return [...seen]
}

export interface ParentSettlement {
  /** Parents OpenFGA held that the row does not. */
  stale: string[]
  /** The page was private only through a stale parent, and now is on its own. */
  keptPrivate: boolean
  /** Pages whose index entry must be rebuilt, enqueued in the caller's transaction. */
  outbox: { id: string; pageId: string }[]
}

/**
 * reconcilePageParent for a page nobody asked to open up: a restore, a purge of its old folder, or a
 * repair. When a parent being removed makes the page private, the page first gets its own marker, loses
 * its public grants, and receives the old folders' member and group grants. Folder share links are not
 * carried over. A throw at any step leaves the old parent in place.
 */
export async function settlePageParent(
  tx: Sql,
  fga: OpenFgaClient,
  args: { tenant: { id: string; plan: string }; pageId: string; parentId: string | null; actor: string; keep?: readonly string[] },
): Promise<ParentSettlement> {
  const { tenant, pageId, parentId, actor, keep = [] } = args
  const outbox: ParentSettlement['outbox'] = []
  const held = await fgaParentsOf(fga, pageId)
  const stale = held.filter((p) => p !== parentId && !keep.includes(p))
  const missing = parentId !== null && !held.includes(parentId)
  const closed: string[] = []
  for (const p of stale) if (await isEffectivelyPrivate(fga, p)) closed.push(p)
  const keepPrivate = closed.length > 0 && !(parentId && await isEffectivelyPrivate(fga, parentId))
  if (stale.length > 0 || missing) {
    const { descendantIds } = await import('./routes/pages.js')
    const subtree = [pageId, ...(await descendantIds(tx, pageId))]
    const rows = await tx<{ id: string; parent_id: string | null; published_at: Date | null; deleted_root_id: string | null }[]>`
      SELECT id, parent_id, published_at, deleted_root_id FROM pages WHERE id = ANY(${subtree})`
    if (keepPrivate) {
      await writePrivateMarkers(fga, pageId)
      await auditIfEntitled(tx, tenant, { actor, action: 'page.made_private', target: `page:${pageId}` })
      for (const id of subtree) await stripPublicGrant(fga, id)
      await copyFolderGrants(tx, fga, { tenant, actor, folders: closed, rootId: pageId, rows })
    }
    // Who can open these pages changed either way. Drafts and trashed pages are not indexed.
    for (const r of rows) {
      if (r.published_at && !r.deleted_root_id) outbox.push({ id: await enqueueOutbox(tx, { tenantId: tenant.id, pageId: r.id, operation: 'upsert' }), pageId: r.id })
    }
  }
  await reconcilePageParent(fga, pageId, parentId, keep)
  return { stale, keptPrivate: keepPrivate, outbox }
}

// Folder grants never reached drafts, so they go only onto the topmost published pages, from where
// they cascade as before.
async function copyFolderGrants(
  tx: Sql,
  fga: OpenFgaClient,
  args: {
    tenant: { id: string; plan: string }; actor: string; folders: string[]; rootId: string
    rows: { id: string; parent_id: string | null; published_at: Date | null }[]
  },
): Promise<void> {
  const chain = await fgaSelfAndAncestors(fga, args.folders)
  const grants = new Map<string, { principal: string; capability: string }>()
  for (const folder of chain) {
    for (const t of await readObjectTuples(fga, `page:${folder}`)) {
      const capability = CASCADING_LEAF_CAPABILITY[t.relation as keyof typeof CASCADING_LEAF_CAPABILITY]
      if (!capability) continue
      if (!/^user:[^*\s]+$/.test(t.user) && !/^group:\S+#member$/.test(t.user)) continue
      grants.set(`${capability}|${t.user}`, { principal: t.user, capability })
    }
  }
  if (grants.size === 0) return
  // A group's OpenFGA id is a hash, so its display name comes with the assignment.
  const names = new Map((await tx<{ principal: string; group_name: string }[]>`
    SELECT principal, group_name FROM role_assignments
    WHERE resource_type = 'page' AND resource_id = ANY(${chain}) AND group_name IS NOT NULL`).map((r) => [r.principal, r.group_name]))
  const targets: string[] = []
  const queue = [args.rootId]
  while (queue.length) {
    const row = args.rows.find((r) => r.id === queue[0])
    const id = queue.shift()!
    if (row?.published_at) targets.push(id)
    else queue.push(...args.rows.filter((r) => r.parent_id === id && r.id !== args.rootId).map((r) => r.id))
  }
  const { assignRoleWithinTx } = await import('./routes/roles.js')
  for (const target of targets) {
    for (const g of grants.values()) {
      const groupName = names.get(g.principal)
      await assignRoleWithinTx(tx, fga, {
        tenant: args.tenant, roleId: null, builtinCapability: g.capability, capabilities: [g.capability as never],
        resourceType: 'page', resourceId: target, principal: g.principal, actorSub: args.actor.replace(/^user:/, ''),
        ...(groupName ? { groupName } : {}),
        onDuplicate: 'ignore', skipAudit: true,
      })
    }
    await auditIfEntitled(tx, args.tenant, { actor: args.actor, action: 'page.access_granted', target: `page:${target}` })
  }
}

/**
 * Before the tuples of `doomedIds` are deleted, settle every page outside that set whose `page#parent`
 * still points into it, or the page would lose the privacy it takes from there. A throw stops the purge
 * before anything is deleted.
 */
export async function rescuePagesPointingInto(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { tenant: { id: string; plan: string }; doomedIds: string[]; actor: string },
): Promise<void> {
  const doomed = new Set(args.doomedIds)
  const strays = new Set<string>()
  for (const id of doomed) {
    for (const t of await readUserTuplesByType(fga, `page:${id}`, 'page:', 'parent')) {
      const child = t.object.slice('page:'.length)
      if (!doomed.has(child)) strays.add(child)
    }
  }
  for (const id of strays) {
    const outbox = await db.tx(async (tx) => {
      const row = await lockPageRow(tx, id)
      if (!row) return []
      // Moved under a doomed page after the caller listed them.
      const parentId = row.parent_id && doomed.has(row.parent_id) ? null : row.parent_id
      if (parentId !== row.parent_id) await tx`UPDATE pages SET parent_id = NULL WHERE id = ${id}`
      return (await settlePageParent(tx, fga, { tenant: args.tenant, pageId: id, parentId, actor: args.actor })).outbox
    })
    for (const o of outbox) processOutboxAsync(driver, o.id, { tenantId: args.tenant.id, pageId: o.pageId, operation: 'upsert' })
  }
}

/** Lock the tree a page is in and return its row as it stands under the lock. */
export async function lockPageRow(
  tx: Sql, pageId: string,
): Promise<{ space_id: string; parent_id: string | null; deleted_at: Date | null; deleted_root_id: string | null } | null> {
  const read = async () => (await tx<{ space_id: string; parent_id: string | null; deleted_at: Date | null; deleted_root_id: string | null }[]>`
    SELECT space_id, parent_id, deleted_at, deleted_root_id FROM pages WHERE id = ${pageId}`)[0] ?? null
  const seen = await read()
  if (!seen) return null
  await lockPageTree(tx, [seen.space_id])
  const row = await read()
  if (row && row.space_id !== seen.space_id) {
    throw Object.assign(new Error('the page was moved at the same time'), { statusCode: 409, code: 'page_moved_concurrently' })
  }
  return row
}
