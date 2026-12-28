// Erase one person's account in one workspace. Callers authorize, and the subject is always one the
// request proved. Shared content stays with authorship rewritten to a fresh `wdel_` tombstone. The
// person's own rows, personal space and private drafts are deleted. Database changes commit in one
// transaction, then tuples are flushed and read back. The erasure stays pending until the read-back
// is empty.
import { rescuePagesPointingInto } from '../page-parent.js'
import { randomUUID } from 'node:crypto'
import type { Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'
import { readObjectTuples, readUserTuplesByType } from '@wikistead/authz'
import { emit } from '@wikistead/events'
import type { TenantDb } from '../db/index.js'
import { processOutboxAsync } from '../search/outbox.js'
import { enqueueTupleDeletes, flushTupleDeletes, type TupleIntent } from '../db/tuple-outbox.js'
import { auditIfEntitled } from '../audit/sink.js'
import { deleteSpaceRowsInTx, listAllGroupNames } from '../routes/spaces.js'
import { deletePageRowsInTx, descendantIds } from '../routes/pages.js'
import { tupleUserReachesLive } from '../routes/orphan-drafts.js'
import { groupFgaId } from './group-sync.js'
import { isLastAdmin } from './last-admin.js'
import { assertClosingIsSafe, assertNotLastExemptAdmin } from './login-methods.js'
import { TOMBSTONE_SUB_PREFIX, isTombstoneSub } from './reserved-subs.js'
import { removeMemberInTx, finishMemberRemoval, type MemberRemovalDeps } from './member-removal.js'
import { destroyMemberSessions } from './session.js'

/**
 * What an erasure does with each column that can hold a subject (bare or `user:<sub>`).
 * `account-erasure-ledger.test.ts` fails on a subject-shaped column missing here.
 */
export type ErasureFate =
  | { fate: 'tombstone' }
  | { fate: 'delete' }
  | { fate: 'personal-space' }
  | { fate: 'exempt'; why: string }

const T = { fate: 'tombstone' } as const
const D = { fate: 'delete' } as const
const NOT_A_SUBJECT = { fate: 'exempt', why: 'not a subject (the column name matches the scan, the value is a setting or a class)' } as const

export const ERASURE_COLUMNS: Readonly<Record<string, ErasureFate>> = {
  // Authorship in content the workspace keeps.
  'comments.author_sub': T,
  'comment_threads.created_by': T,
  'comment_threads.resolved_by': T,
  'pages.created_by': T,
  'pages.updated_by': T,
  'pages.deleted_by': T,
  'revisions.created_by': T,
  'checkbox_events.actor': T,
  'feed_events.actor': T,
  'share_links.created_by': T,
  'templates.created_by': T,
  'webhooks.created_by': T,
  // Who installed or last changed a workspace's extension (workspace configuration it keeps).
  'extension_installs.installed_by': T,
  'extension_installs.updated_by': T,
  'extension_settings.updated_by': T,
  'group_role_mappings.created_by': T,
  'group_admin_mappings.created_by': T,
  'sso_exemptions.created_by': T,
  'patrolled_events.patrolled_by': T,
  'invites.invited_by': T,
  // Who created or ended a workspace invite link (workspace configuration it keeps).
  'invite_links.created_by': T,
  'invite_links.ended_by': T,
  'invite_link_requests.decided_by': T,
  'imports.executor_sub': T,
  'seat_change_log.actor': T,
  // A voucher grant records the redeeming member, and an operator grant records the operator.
  'plan_grants.created_by': T,
  // The person's own rows.
  'members.sub': D,
  'api_keys.owner_user_id': D,
  'mcp_oauth_refresh_tokens.sub': D,
  'local_credentials.member_sub': D,
  'password_resets.member_sub': D,
  'member_email_proofs.member_sub': D,
  'member_factors.member_sub': D,
  'member_sessions.sub': D,
  'member_recovery_codes.member_sub': D,
  'member_identities.member_sub': D,
  'member_connection_groups.member_sub': D,
  'member_pins.member_sub': D,
  'watches.member_sub': D,
  // removeMemberInTx has already deleted these and queued the stored zip for purge.
  'member_data_exports.member_sub': D,
  'auto_watch_marks.member_sub': D,
  'notifications.member_sub': D,
  'email_outbox.member_sub': D,
  'page_view_roster.member_sub': D,
  'analytics_outbox.member_sub': D,
  // A body-mention scan the person's publish queued and the drain has not reached yet.
  'mention_scan_outbox.actor_sub': D,
  'mention_scan_outbox.member_ids': { fate: 'exempt', why: 'member row ids resolved against members at drain time; an erased member has no row to resolve to' },
  'role_assignments.principal': D,
  'sso_exemptions.member_sub': D,
  'orphan_claims.admin_sub': D,
  // The address next to the subject would link the two.
  'invites.accepted_sub': D,
  // The record that this person joined through a workspace invite link.
  'invite_link_joins.sub': D,
  'invite_link_requests.sub': D,
  'spaces.personal_owner_sub': { fate: 'personal-space' },
  // Kept.
  'audit_log.actor': { fate: 'exempt', why: 'the per-tenant audit hash chain is never rewritten' },
  'audit_outbox.actor': { fate: 'exempt', why: 'rows waiting to join the audit chain, which keeps subjects' },
  'fga_tuple_outbox.subject': { fate: 'exempt', why: "the queued deletes of the person's own tuples; each row leaves when its delete lands" },
  'member_erasures.pending_sub': { fate: 'exempt', why: 'the retry record of this erasure; cleared when it completes' },
  'member_identities.external_subject': { fate: 'exempt', why: 'deleted with its row (member_identities.member_sub)' },
  'operator_ledger_outbox.actor': { fate: 'exempt', why: 'a system or operator principal, never a member (migration 179 CHECK)' },
  'operator_audit_log.actor': { fate: 'exempt', why: 'an operator principal, never a member' },
  'operator_console_access_log.sub': { fate: 'exempt', why: 'an operator principal, never a member' },
  'tenant_transparency_log.actor': { fate: 'exempt', why: 'an operator pseudonym, never a member' },
  'plan_grants.revoked_by': { fate: 'exempt', why: 'an operator principal, never a member (only the operator revokes a grant: `operator:<name>`)' },
  'vouchers.created_by': { fate: 'exempt', why: 'an operator principal, never a member (only the operator issues a voucher: `operator:<name>`)' },
  'vouchers.revoked_by': { fate: 'exempt', why: 'an operator or system principal, never a member (`operator:<name>`, or the account erasure revoking a bound gift)' },
  // Only addresses are held here. Account erasure removes or redacts them.
  'vouchers.recipients': { fate: 'exempt', why: 'email addresses, erased with the account they belong to (account erasure), not with a workspace membership' },
  'tenants.deletion_requested_by': T,
  'analytics_outbox.viewer_class': NOT_A_SUBJECT,
  'feed_events.mention_source': NOT_A_SUBJECT,
  'mention_notices.member_id': { fate: 'exempt', why: 'the opaque members.id, not a subject; removeMemberInTx deletes these rows before the member row' },
  'page_view_daily.viewer_class': NOT_A_SUBJECT,
  'tenant_login_prefs.second_factor_kinds': NOT_A_SUBJECT,
  'tenant_oidc.subject_prefix': NOT_A_SUBJECT,
  'tenants.stripe_subscription_id': NOT_A_SUBJECT,
  'tenants.stripe_ended_subscription_id': NOT_A_SUBJECT,
  'tenants.removal_subscription_id': NOT_A_SUBJECT,
  'member_passkeys.factor_id': NOT_A_SUBJECT,
  'member_totp_secrets.factor_id': NOT_A_SUBJECT,
}

/** The column-name shape the ledger test scans the schema for. */
export const SUBJECT_COLUMN_RE = /(_sub|_by|actor|principal|owner|user_id|subject|author|^sub$|recipient|member|mention|viewer|assignee|executor)/

// FGA types a `user:` principal can be written on (infra/openfga/model.fga).
const USER_TUPLE_TYPES = ['tenant:', 'group:', 'space:', 'page:', 'template:'] as const

/** A fresh, unlinkable tombstone subject. */
export const newTombstone = (): string => `${TOMBSTONE_SUB_PREFIX}${randomUUID()}`

export class ErasureRefusedError extends Error {
  constructor(readonly code: 'not_found' | 'sole_admin', readonly statusCode: 404 | 409) {
    super(code === 'not_found' ? 'member not found' : 'the last administrator cannot be erased')
  }
}

export interface ErasureResult {
  /** The member_erasures row, used as the retry key. Names nobody once complete. */
  erasureId: string
  /** `complete` only after the authorization read-back came back empty. */
  status: 'complete' | 'incomplete'
  /** How many authorship references were rewritten to the tombstone. */
  tombstonedRows: number
  /** How many pages (personal space and drafts) were deleted. */
  deletedPages: number
}

const isOurTombstoneColumn = (key: string): boolean => ERASURE_COLUMNS[key]?.fate === 'tombstone'

function splitKey(key: string): [string, string] {
  const dot = key.indexOf('.')
  return [key.slice(0, dot), key.slice(dot + 1)]
}

/**
 * Erase `sub` from the workspace `db` is scoped to. Refuses a non-member (404) or the last
 * administrator (409). Sole-member and SCIM refusals, and the grace period, belong to the callers.
 */
export async function eraseMember(
  db: TenantDb,
  deps: MemberRemovalDeps,
  tenant: Tenant,
  sub: string,
  opts: { tombstone?: string } = {},
): Promise<ErasureResult> {
  // The hard-delete job passes the tombstone it wrote to the erasure journal, so a replay after a
  // restore rewrites authorship to the same one.
  if (opts.tombstone !== undefined && !isTombstoneSub(opts.tombstone)) throw new Error('eraseMember: not a tombstone subject')
  const [member] = await db.sql<[{ role: string; groups: string[] | null }?]>`
    SELECT role, groups FROM members WHERE sub = ${sub}`
  if (!member) throw new ErasureRefusedError('not_found', 404)
  if (member.role === 'admin') {
    if (await isLastAdmin(db.sql, sub)) throw new ErasureRefusedError('sole_admin', 409)
    // Machine callers always confirm, and the unconditional minimum still throws.
    await assertNotLastExemptAdmin(db, tenant, sub, true)
    await assertClosingIsSafe(db, tenant, { deactivating: sub }, { confirm: true })
  }

  // Read what will be deleted before changing anything.
  const [personal] = await db.sql<[{ id: string }?]>`SELECT id FROM spaces WHERE personal_owner_sub = ${sub}`
  const personalPages = personal
    ? await db.sql<{ id: string; tenant_id: string }[]>`SELECT id, tenant_id FROM pages WHERE space_id = ${personal.id}`
    : []
  const draftIds = await erasableDraftIds(db, deps, sub, personal?.id ?? null)
  const doomedPageIds = [...personalPages.map((p) => p.id), ...draftIds]
  // First, so the grants it may copy onto another page are among the tuples read below.
  await rescuePagesPointingInto(db, deps.fga, deps.searchDriver, { tenant, doomedIds: doomedPageIds, actor: 'system' })
  // Tuples to delete are queued inside the transaction, so a crash after commit cannot leave a
  // grant behind.
  const scope: TupleScope = {
    tenantId: tenant.id,
    groupNames: new Set([...(member.groups ?? []), ...(await listAllGroupNames(db))]),
    doomed: new Set([...doomedPageIds.map((id) => `page:${id}`), ...(personal ? [`space:${personal.id}`] : [])]),
  }
  const intents = new Map<string, TupleIntent>()
  const add = (t: { user: string; relation: string; object: string }) =>
    intents.set(`${t.user}|${t.relation}|${t.object}`, { subject: t.user, relation: t.relation, object: t.object })
  for (const t of await userTuplesHere(db, deps, sub, scope)) {
    // The membership tuples are deleted by the removal itself (FGA last, so failure rolls back).
    if (t.object === `tenant:${tenant.id}` && (t.relation === 'member' || t.relation === 'admin')) continue
    add(t)
  }
  for (const object of scope.doomed) {
    for (const t of await readObjectTuples(deps.fga, object)) add(t)
  }

  // Step 1: one transaction
  const tombstone = opts.tombstone ?? newTombstone()
  const searchOutbox: { id: string; pageId: string }[] = []
  const { erasureId, removal, tombstonedRows } = await db.tx(async (tx) => {
    const [row] = await tx<[{ id: string }]>`
      INSERT INTO member_erasures (tenant_id, pending_sub) VALUES (${tenant.id}, ${sub}) RETURNING id`
    const removal = await removeMemberInTx(tx, deps.fga, tenant, { sub, role: member.role, groups: member.groups }, { auditActor: 'system', mode: 'erase' })
    if (personal) {
      for (const e of await deleteSpaceRowsInTx(tx, { tenantId: tenant.id, spaceId: personal.id, pages: personalPages })) {
        searchOutbox.push({ id: e.id, pageId: e.pageId })
      }
    }
    if (draftIds.length > 0) searchOutbox.push(...(await deletePageRowsInTx(tx, { tenantId: tenant.id, ids: draftIds })))
    const tombstonedRows = await rewriteAuthorship(tx, tenant.id, sub, tombstone)
    await deleteOwnRows(tx, tenant.id, sub)
    await enqueueTupleDeletes(tx, tenant.id, [...intents.values()])
    // Audit the erasure id only, never the subject or tombstone.
    await auditIfEntitled(tx, tenant, { actor: 'system', action: 'member.erased', target: `erasure:${row.id}` })
    return { erasureId: row.id, removal, tombstonedRows }
  })

  // Steps 2-3: authorization, sessions, search
  await finishMemberRemoval(db, deps, tenant, sub, removal)
  await flushTupleDeletes(deps.fga, tenant.id, [...intents.values()])
  for (const o of searchOutbox) processOutboxAsync(deps.searchDriver, o.id, { tenantId: tenant.id, pageId: o.pageId, operation: 'delete' })
  for (const keyId of removal.revokedKeyIds) emit({ type: 'api_key.revoked', tenantId: tenant.id, keyId, actorId: 'system' })
  emit({ type: 'member.removed', tenantId: tenant.id, actorId: 'system', targetSub: sub })

  const status = await confirmErasure(db, deps, erasureId, sub, scope)
  return { erasureId, status, tombstonedRows, deletedPages: doomedPageIds.length }
}

/**
 * Retry the authorization cleanup of unconfirmed erasures. Idempotent.
 */
export async function retryIncompleteErasures(db: TenantDb, deps: MemberRemovalDeps, tenant: Tenant): Promise<{ completed: number; pending: number }> {
  const rows = await db.sql<{ id: string; pending_sub: string }[]>`
    SELECT id, pending_sub FROM member_erasures WHERE completed_at IS NULL ORDER BY created_at`
  let completed = 0
  for (const r of rows) {
    // A reused subject seated again is a new person, so a retry must not take their tuples.
    const [back] = await db.sql<[{ n: number }]>`SELECT count(*)::int AS n FROM members WHERE sub = ${r.pending_sub}`
    if ((back?.n ?? 0) > 0) {
      await db.sql`UPDATE member_erasures SET completed_at = now(), pending_sub = NULL WHERE id = ${r.id}`
      completed += 1
      continue
    }
    const scope: TupleScope = { tenantId: tenant.id, groupNames: new Set(await listAllGroupNames(db)), doomed: new Set() }
    const left = await userTuplesHere(db, deps, r.pending_sub, scope)
    await flushTupleDeletes(deps.fga, tenant.id, left.map((t) => ({ subject: t.user, relation: t.relation, object: t.object })))
    await destroyMemberSessions(tenant.id, r.pending_sub)
    if ((await confirmErasure(db, deps, r.id, r.pending_sub, scope)) === 'complete') completed += 1
  }
  return { completed, pending: rows.length - completed }
}

// On an empty read-back, mark complete and forget the subject in one statement.
async function confirmErasure(
  db: TenantDb,
  deps: MemberRemovalDeps,
  erasureId: string,
  sub: string,
  scope: TupleScope,
): Promise<'complete' | 'incomplete'> {
  const left = await userTuplesHere(db, deps, sub, scope)
  if (left.length > 0) {
    console.error('[account-erasure] authorization read-back is not empty; the erasure stays pending', { erasureId, remaining: left.length })
    await db.sql`UPDATE member_erasures SET attempts = attempts + 1 WHERE id = ${erasureId}`
    return 'incomplete'
  }
  await db.sql`UPDATE member_erasures SET completed_at = now(), pending_sub = NULL, attempts = attempts + 1 WHERE id = ${erasureId}`
  return 'complete'
}

/** Which objects count as this workspace's. */
interface TupleScope {
  tenantId: string
  /** Every group name of the workspace (group objects are a one-way hash of tenant and name). */
  groupNames: Set<string>
  /** Objects this erasure deletes, gone from the tables by the time of the read-back. */
  doomed: Set<string>
}

// Tuples naming the person on this workspace's objects. The FGA store spans workspaces, so only
// objects this RLS-scoped handle can see (or is deleting) count.
async function userTuplesHere(
  db: TenantDb,
  deps: MemberRemovalDeps,
  sub: string,
  scope: TupleScope,
): Promise<{ user: string; relation: string; object: string }[]> {
  const user = `user:${sub}`
  const all = (await Promise.all(USER_TUPLE_TYPES.map((type) => readUserTuplesByType(deps.fga, user, type)))).flat()
  const groups = new Set([...scope.groupNames].map((g) => `group:${groupFgaId(scope.tenantId, g)}`))
  const idsOf = (type: string) => [...new Set(all.filter((t) => t.object.startsWith(`${type}:`)).map((t) => t.object.slice(type.length + 1)))]
  const owned = new Set<string>()
  for (const [type, table] of [['space', 'spaces'], ['page', 'pages'], ['template', 'templates']] as const) {
    const ids = idsOf(type)
    if (ids.length === 0) continue
    for (const r of await db.sql<{ id: string }[]>`SELECT id FROM ${db.sql(table)} WHERE id = ANY(${ids})`) owned.add(`${type}:${r.id}`)
  }
  return all.filter((t) => t.object === `tenant:${scope.tenantId}` || groups.has(t.object) || scope.doomed.has(t.object) || owned.has(t.object))
}

// Never-published drafts by this person, outside the personal space, that no other live principal
// can reach (the trash marker is ignored). A subtree holding someone else's page is kept.
async function erasableDraftIds(db: TenantDb, deps: MemberRemovalDeps, sub: string, personalSpaceId: string | null): Promise<string[]> {
  const candidates = await db.sql<{ id: string; parent_id: string | null }[]>`
    SELECT id, parent_id FROM pages
     WHERE created_by = ${sub} AND published_at IS NULL
       ${personalSpaceId ? db.sql`AND space_id <> ${personalSpaceId}` : db.sql``}`
  if (candidates.length === 0) return []
  const live = new Set((await db.sql<{ sub: string }[]>`SELECT sub FROM members WHERE sub <> ${sub}`).map((m) => `user:${m.sub}`))
  const unreachable = new Set<string>()
  for (const c of candidates) {
    const tuples = await readObjectTuples(deps.fga, `page:${c.id}`)
    if (!tuples.some((t) => t.relation !== 'trashed' && tupleUserReachesLive(t.user, live))) unreachable.add(c.id)
  }
  // A draft goes only if its whole subtree is this person's unreachable drafts.
  const roots: string[] = []
  const doomed: string[] = []
  for (const c of candidates) {
    if (!unreachable.has(c.id) || (c.parent_id && unreachable.has(c.parent_id))) continue
    const subtree = [c.id, ...(await descendantIds(db.sql, c.id))]
    if (subtree.every((id) => unreachable.has(id))) {
      roots.push(c.id)
      doomed.push(...subtree)
    }
  }
  return doomed
}

// Rewrite every tombstone column, both stored forms, in this workspace only.
async function rewriteAuthorship(tx: Sql, tenantId: string, sub: string, tombstone: string): Promise<number> {
  const principal = `user:${sub}`
  let n = 0
  for (const key of Object.keys(ERASURE_COLUMNS).filter(isOurTombstoneColumn)) {
    const [table, column] = splitKey(key)
    // `tenants` is the registry itself (no tenant_id, no RLS): scoped by its primary key instead.
    const scope = table === 'tenants' ? tx`id = ${tenantId}` : tx`tenant_id = ${tenantId}`
    const rows = await tx`
      UPDATE ${tx(table)}
         SET ${tx(column)} = CASE WHEN ${tx(column)} = ${sub} THEN ${tombstone} ELSE ${`user:${tombstone}`} END
       WHERE ${scope} AND ${tx(column)} IN (${sub}, ${principal})`
    n += rows.count
  }
  return n
}

// Delete the person's own rows. Most are already gone, so this is a backstop.
async function deleteOwnRows(tx: Sql, tenantId: string, sub: string): Promise<void> {
  const principal = `user:${sub}`
  for (const [key, f] of Object.entries(ERASURE_COLUMNS)) {
    if (f.fate !== 'delete') continue
    const [table, column] = splitKey(key)
    await tx`DELETE FROM ${tx(table)} WHERE tenant_id = ${tenantId} AND ${tx(column)} IN (${sub}, ${principal})`
  }
}
