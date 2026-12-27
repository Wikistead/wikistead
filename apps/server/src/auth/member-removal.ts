// The member-removal transaction, shared by admin removal, leaving and account erasure. Callers keep
// their own guards and emits, and call the two halves around the commit.
import type { Sql } from 'postgres'
import type IORedis from 'ioredis'
import type { OpenFgaClient } from '@openfga/sdk'
import type { Tenant } from '@wikistead/types'
import { deleteTuples, readUserTuplesByType } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import type { SearchDriver } from '../search/index.js'
import { enqueueOutbox, processOutboxAsync } from '../search/outbox.js'
import { reindexPublishedPages } from '../routes/spaces.js'
import { groupFgaId } from './group-sync.js'
import { enqueueTupleDeletes, flushTupleDeletes, type TupleIntent } from '../db/tuple-outbox.js'
import { lockSeats } from './invites.js'
import { restoreSeatRoomAfterFree } from './seat-room.js'
import { destroyMemberSessions } from './session.js'
import { revokeRefreshTokensForSub } from './mcp-oauth-refresh.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { auditIfEntitled } from '../audit/sink.js'

export interface MemberRemovalDeps { fga: OpenFgaClient; valkey: IORedis; searchDriver: SearchDriver }

/** The member as read before the transaction. */
export interface MemberRemovalTarget { sub: string; role: string; groups: string[] | null }

export interface MemberRemovalOpts {
  /** Audit actor (`user:<sub>`, `system`). */
  auditActor: string
  /**
   * `remove` (default): API keys and refresh tokens are revoked (rows stay auditable).
   * `erase`: rows carrying the subject are deleted and no ledger row names the member.
   */
  mode?: 'remove' | 'erase'
  /**
   * Ledger action in `remove` mode. A person leaving writes `member.left`.
   */
  auditAction?: 'member.removed' | 'member.left'
}

/** Carried from the transaction to the post-commit half. */
export interface MemberRemovalState { revokedKeyIds: string[]; groupIntents: TupleIntent[] }

/**
 * In-transaction half. The FGA membership delete is last so its failure rolls back the rows.
 */
export async function removeMemberInTx(
  tx: Sql,
  fga: OpenFgaClient,
  tenant: Tenant,
  target: MemberRemovalTarget,
  opts: MemberRemovalOpts,
): Promise<MemberRemovalState> {
  // Same lock as seat checks: the freed seat may unfreeze a member.
  await lockSeats(tx, tenant.id)
  // The mention ledger's FK cascade is not replicated in namespaced tenants, so delete explicitly.
  await tx`DELETE FROM mention_notices WHERE member_id IN (SELECT id FROM members WHERE sub = ${target.sub})`
  const [removedMember] = await tx<{ avatar_image_key: string | null }[]>`
    DELETE FROM members WHERE sub = ${target.sub} RETURNING avatar_image_key
  `
  await restoreSeatRoomAfterFree(tx, tenant.id)
  if (removedMember?.avatar_image_key) {
    await enqueueStoragePurge(tx, { tenantId: tenant.id, kind: 'member_avatar', s3Key: removedMember.avatar_image_key })
  }
  // Delete their data exports. Stored zips go through the purge outbox.
  const exports = await tx<{ object_name: string | null }[]>`
    DELETE FROM member_data_exports WHERE tenant_id = ${tenant.id} AND member_sub = ${target.sub} RETURNING object_name`
  for (const e of exports) {
    if (e.object_name) await enqueueStoragePurge(tx, { tenantId: tenant.id, kind: 'data_export', s3Key: e.object_name })
  }
  // Their watches too, so their inbox rows stop accumulating.
  await tx`DELETE FROM watches WHERE member_sub = ${target.sub}`
  // Delete credentials and personal history explicitly. FK cascades exist in the logical schema but
  // are not replicated in namespaced tenants, and a stale credential must not outlive the member.
  await tx`DELETE FROM local_credentials WHERE member_sub = ${target.sub}`
  await tx`DELETE FROM password_resets WHERE member_sub = ${target.sub}`
  await tx`DELETE FROM member_email_proofs WHERE member_sub = ${target.sub}`
  await tx`DELETE FROM member_factors WHERE member_sub = ${target.sub}`
  // Recovery codes are deleted outright so they cannot attach to a later holder of this sub.
  await tx`DELETE FROM member_recovery_codes WHERE member_sub = ${target.sub}`
  await tx`DELETE FROM page_view_roster WHERE member_sub = ${target.sub}`
  await tx`DELETE FROM analytics_outbox WHERE tenant_id = ${tenant.id} AND viewer_class = 'member' AND member_sub = ${target.sub}`
  // API keys outlive sessions, so revoke them (deleted when erasing).
  const erase = opts.mode === 'erase'
  const revoked = erase
    // Only the live ones are reported as revoked.
    ? (await tx<{ id: string; live: boolean }[]>`
        DELETE FROM api_keys WHERE owner_user_id = ${target.sub}
        RETURNING id, (revoked_at IS NULL) AS live`).filter((k) => k.live)
    : await tx<{ id: string }[]>`
        UPDATE api_keys SET revoked_at = now()
        WHERE owner_user_id = ${target.sub} AND revoked_at IS NULL
        RETURNING id`
  // MCP refresh tokens would otherwise keep minting access tokens. Not restored on re-add.
  if (erase) await tx`DELETE FROM mcp_oauth_refresh_tokens WHERE tenant_id = ${tenant.id} AND sub = ${target.sub}`
  else await revokeRefreshTokensForSub(tx, tenant.id, target.sub)
  // Delete the admin tuple only if it exists: FGA rejects a batch naming a missing tuple.
  const tuples = [{ user: `user:${target.sub}`, relation: 'member', object: `tenant:${tenant.id}` }]
  if (target.role === 'admin') tuples.push({ user: `user:${target.sub}`, relation: 'admin', object: `tenant:${tenant.id}` })
  await deleteTuples(fga, tuples) // FGA last: rollback on failure
  // Also drop group tuples (from members.groups). Left behind they keep granting access, and make the
  // same sub's next login fail on a duplicate FGA write. Intents are queued in the transaction and
  // applied after commit, so a crash cannot lose them.
  const groupIntents: TupleIntent[] = (target.groups ?? []).map((g) => ({
    subject: `user:${target.sub}`,
    relation: 'member',
    object: `group:${groupFgaId(tenant.id, g)}`,
  }))
  await enqueueTupleDeletes(tx, tenant.id, groupIntents)
  // Audit in the same transaction (no-op unless a sink is registered).
  if (!erase) await auditIfEntitled(tx, tenant, { actor: opts.auditActor, action: opts.auditAction ?? 'member.removed', target: `user:${target.sub}` })
  for (const k of revoked) {
    await auditIfEntitled(tx, tenant, { actor: opts.auditActor, action: 'api_key.revoked', target: `api_key:${k.id}` })
  }
  return { revokedKeyIds: revoked.map((k) => k.id), groupIntents }
}

/** Post-commit half: group tuple deletes, sessions and the direct-grant sweep. */
export async function finishMemberRemoval(
  db: TenantDb,
  deps: MemberRemovalDeps,
  tenant: Tenant,
  sub: string,
  state: MemberRemovalState,
): Promise<void> {
  const { fga } = deps
  // Never throws. On failure the queued rows are drained later.
  await flushTupleDeletes(fga, tenant.id, state.groupIntents)
  await destroyMemberSessions(deps.valkey, tenant.id, sub)
  // Residual direct grants and reindex. Failures are logged, never blocking.
  await sweepMemberDirectGrants(db, fga, deps.searchDriver, { tenantId: tenant.id, sub })
}

// Delete the removed member's direct grants on this tenant's resources (the FGA store is shared across
// tenants) so they cannot revive on re-enrollment. `restricted` tuples are denies and are kept. Affected
// resources are reindexed, since revocation must reach search.
export async function sweepMemberDirectGrants(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { tenantId: string; sub: string },
): Promise<void> {
  const user = `user:${args.sub}`
  const [spaceTuples, pageTuples, tenantTuples] = await Promise.all([
    readUserTuplesByType(fga, user, 'space:'),
    readUserTuplesByType(fga, user, 'page:'),
    // Tenant-scope grants too, or rejoining would revive them.
    readUserTuplesByType(fga, user, 'tenant:'),
  ])
  const id = (object: string) => object.slice(object.indexOf(':') + 1)
  // These queries are RLS-scoped, so they return only this tenant's ids.
  const spaceIds = [...new Set(spaceTuples.map((t) => id(t.object)))]
  const pageIds = [...new Set(pageTuples.map((t) => id(t.object)))]
  const ownedSpaces = new Set(
    spaceIds.length ? (await db.sql<{ id: string }[]>`SELECT id FROM spaces WHERE id = ANY(${spaceIds})`).map((r) => r.id) : [],
  )
  const ownedPages = new Set(
    pageIds.length ? (await db.sql<{ id: string }[]>`SELECT id FROM pages WHERE id = ANY(${pageIds})`).map((r) => r.id) : [],
  )
  const doomed = [
    ...spaceTuples.filter((t) => ownedSpaces.has(id(t.object))),
    ...pageTuples.filter((t) => ownedPages.has(id(t.object)) && t.relation !== 'restricted'),
    // This tenant only. `member`/`admin` were already handled by the removal.
    ...tenantTuples.filter((t) => id(t.object) === args.tenantId && t.relation !== 'member' && t.relation !== 'admin'),
  ]
  // Delete assignment rows too, regardless of `origin`, or they show as an unknown member. Keyed by
  // principal under RLS instead of being derived from tuples, so rows whose tuple is already gone are caught.
  // The tuple deletes are queued in the same transaction: once the rows are gone nothing else records
  // these grants, and a rejoining member would get back any that stayed in the store.
  const intents: TupleIntent[] = doomed.map((t) => ({ subject: t.user, relation: t.relation, object: t.object }))
  await db.tx(async (tx) => {
    await tx`DELETE FROM role_assignments WHERE principal = ${user}`
    await enqueueTupleDeletes(tx, args.tenantId, intents)
  }).catch((err) => console.error('[members:sweep] assignment rows remain and tuple deletes are not queued', { sub: args.sub, err }))
  // Never throws. A delete that fails stays queued for the drain.
  await flushTupleDeletes(fga, args.tenantId, intents)
  // Reindex pages whose viewers may have changed, directly or via their space.
  const touchedPages = doomed.filter((t) => t.object.startsWith('page:')).map((t) => id(t.object))
  if (touchedPages.length) {
    const entries: { oid: string; pageId: string }[] = []
    await db.tx(async (tx) => {
      for (const pageId of new Set(touchedPages)) {
        entries.push({ oid: await enqueueOutbox(tx, { tenantId: args.tenantId, pageId, operation: 'upsert' }), pageId })
      }
    })
    for (const e of entries) processOutboxAsync(driver, e.oid, { tenantId: args.tenantId, pageId: e.pageId, operation: 'upsert' })
  }
  const touchedSpaces = new Set(doomed.filter((t) => t.object.startsWith('space:')).map((t) => id(t.object)))
  for (const spaceId of touchedSpaces) await reindexPublishedPages(db, driver, args.tenantId, spaceId)
}
