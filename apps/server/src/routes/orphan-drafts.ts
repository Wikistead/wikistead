import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { emit } from '@wikistead/events'
import { writeTuples, deleteTuples, readObjectTuples, requireTenantAdminOr404 } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import { auditIfEntitled } from '../audit/sink.js'
import { problem, problemFromLegacy } from '../problem.js'

// A claim that is not reassigned expires after this. Enforced by the reconciling sweep, since the FGA
// model has no time condition for user grants.
export const CLAIM_TTL_SECONDS = 24 * 60 * 60

// Admin recovery of orphaned drafts. An unpublished page is reachable only through its creator's
// grant (tenant admins do not inherit it), so deleting the creator leaves the draft unreachable.
// Admins can list such drafts, claim one for temporary access, and reassign it. Each step is audited.
// Non-admins get 404 on every route so the feature's existence is not revealed.

// Re-exported for the authorization tests.
export { requireTenantAdminOr404 }

/** `claimed`: the requesting admin holds a live claim on it and has not handed it over yet. */
export interface OrphanDraft { id: string; title: string; createdAt: Date; claimed?: boolean }

// `user:<sub>` for every current member of the tenant (RLS-scoped).
async function liveMemberSubs(db: TenantDb): Promise<Set<string>> {
  const members = await db.sql<{ sub: string }[]>`SELECT sub FROM members`
  return new Set(members.map((m) => `user:${m.sub}`))
}

// Whether any grant on the page reaches a live principal. Space, public, group and live-member grants
// all count, and groups are assumed live so a shared page is never reported as orphaned.
async function pageHasLiveAccess(fga: OpenFgaClient, pageId: string, liveSubs: Set<string>): Promise<boolean> {
  // Reads every page of tuples, since a truncated read could miss the grant that makes the page reachable.
  const tuples = await readObjectTuples(fga, `page:${pageId}`)
  return tuples.some((t) => tupleUserReachesLive(t.user ?? '', liveSubs))
}

/**
 * The per-tuple orphan rule. Also used by account erasure, which deletes a person's drafts only when
 * no one else can reach them.
 */
export function tupleUserReachesLive(u: string, liveSubs: Set<string>): boolean {
  if (u.startsWith('space:')) return true        // inherits from a space (published/shared)
  if (u === 'user:*') return true                // public
  if (u.includes('#')) return true               // group#member: treat as potentially live
  if (u.startsWith('user:')) return liveSubs.has(u) // a live member holds a direct grant
  return false
}

// Orphaned drafts are unpublished pages with no live access: every grant points at a former member,
// or there are no grants left. A draft whose creator is still a member is never listed.
//
// Maximum drafts checked per request. Each costs an FGA read, so this caps work and is no pagination.
export const ORPHAN_DRAFT_SCAN_LIMIT = 500

export async function listOrphanDrafts(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; adminSub?: string },
): Promise<OrphanDraft[]> {
  // Trashed drafts are excluded: they are recovered from the trash, and listing them here would
  // bypass the trash's permission check.
  const candidates = await db.sql<{ id: string; title: string; created_at: Date }[]>`
    SELECT id, title, created_at FROM pages WHERE published_at IS NULL AND deleted_at IS NULL
    ORDER BY created_at, id LIMIT ${ORPHAN_DRAFT_SCAN_LIMIT}
  `
  const orphans: OrphanDraft[] = []
  if (candidates.length > 0) {
    const liveSubs = await liveMemberSubs(db)
    for (const c of candidates) {
      if (!(await pageHasLiveAccess(fga, c.id, liveSubs))) {
        orphans.push({ id: c.id, title: c.title, createdAt: c.created_at })
      }
    }
  }
  // A claim gives the admin a live grant, so the draft no longer counts as orphaned. Include the
  // caller's own unexpired claims, flagged `claimed`, so they do not disappear mid-handoff.
  if (args.adminSub) {
    const held = await db.sql<{ id: string; title: string; created_at: Date }[]>`
      SELECT p.id, p.title, p.created_at FROM orphan_claims c JOIN pages p ON p.id = c.page_id
      WHERE c.admin_sub = ${args.adminSub} AND c.expires_at > now()
        AND p.published_at IS NULL AND p.deleted_at IS NULL
      ORDER BY p.created_at, p.id LIMIT ${ORPHAN_DRAFT_SCAN_LIMIT}
    `
    for (const h of held) {
      if (!orphans.some((o) => o.id === h.id)) orphans.push({ id: h.id, title: h.title, createdAt: h.created_at, claimed: true })
    }
  }
  return orphans
}

/**
 * How many of a member's drafts would become orphaned if they were removed, using the same rule as
 * `listOrphanDrafts` with the member treated as already gone. Returns a count only, never titles or
 * ids. Bounded by the same scan limit as the list.
 */
export async function countOrphanableDrafts(db: TenantDb, fga: OpenFgaClient, sub: string): Promise<number> {
  const candidates = await db.sql<{ id: string }[]>`
    SELECT id FROM pages WHERE created_by = ${sub} AND published_at IS NULL AND deleted_at IS NULL
    ORDER BY created_at, id LIMIT ${ORPHAN_DRAFT_SCAN_LIMIT}
  `
  if (candidates.length === 0) return 0
  const remaining = await liveMemberSubs(db)
  remaining.delete(`user:${sub}`) // evaluate as though the removal had already happened
  let n = 0
  for (const c of candidates) {
    if (!(await pageHasLiveAccess(fga, c.id, remaining))) n += 1
  }
  return n
}

// Whether one page is currently orphaned. Claim re-checks this on the server at request time.
export async function isOrphanPage(db: TenantDb, fga: OpenFgaClient, pageId: string): Promise<boolean> {
  const [row] = await db.sql<{ published_at: Date | null; deleted_at: Date | null }[]>`
    SELECT published_at, deleted_at FROM pages WHERE id = ${pageId}
  `
  // Trashed pages are not claimable: a claim's manage grant would bypass the trash's permission check.
  if (!row || row.published_at != null || row.deleted_at != null) return false
  const liveSubs = await liveMemberSubs(db)
  return !(await pageHasLiveAccess(fga, pageId, liveSubs))
}

// Claim an orphaned draft: give the admin a temporary `manage` grant so they can read it and pick a
// new owner. The orphan condition is re-checked here, and a non-orphan page is 404 so claim cannot be
// used to reach a live private draft. The primary key allows one claim per page (409 otherwise), and
// the expiry lets the sweep revoke unfinished claims.
export async function claimOrphanDraft(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; pageId: string; adminSub: string; plan?: string; ttlSeconds?: number },
): Promise<{ pageId: string; expiresAt: string }> {
  if (!(await isOrphanPage(db, fga, args.pageId))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  const ttl = args.ttlSeconds ?? CLAIM_TTL_SECONDS
  // Claim row and audit in one transaction, FGA write last so its failure rolls both back.
  const expiresAt = await db.tx(async (tx) => {
    const [claim] = await tx<{ expires_at: Date }[]>`
      INSERT INTO orphan_claims (tenant_id, page_id, admin_sub, expires_at)
      VALUES (${args.tenantId}, ${args.pageId}, ${args.adminSub}, now() + make_interval(secs => ${ttl}))
      ON CONFLICT (tenant_id, page_id) DO NOTHING
      RETURNING expires_at
    `
    if (!claim) throw Object.assign(new Error('already claimed'), { statusCode: 409, code: 'already_claimed' })
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.adminSub}`, action: 'orphan_draft.claimed', target: `page:${args.pageId}` })
    }
    await writeTuples(fga, [{ user: `user:${args.adminSub}`, relation: 'manage_direct', object: `page:${args.pageId}` }])
    return claim.expires_at.toISOString()
  })
  emit({ type: 'orphan_draft.claimed', tenantId: args.tenantId, actorId: args.adminSub, pageId: args.pageId, expiresAt })
  return { pageId: args.pageId, expiresAt }
}

// Reassign a claimed draft to a current member and revoke the admin's temporary grant. Requires a
// claim by this admin.
export async function reassignOrphanDraft(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; pageId: string; adminSub: string; newOwnerSub: string; plan?: string },
): Promise<void> {
  await db.tx(async (tx) => {
    const [claim] = await tx<{ page_id: string }[]>`
      SELECT page_id FROM orphan_claims WHERE page_id = ${args.pageId} AND admin_sub = ${args.adminSub}
    `
    if (!claim) throw Object.assign(new Error('not found'), { statusCode: 404 })
    const [member] = await tx<{ sub: string }[]>`SELECT sub FROM members WHERE sub = ${args.newOwnerSub}`
    if (!member) throw Object.assign(new Error('new owner must be a tenant member'), { statusCode: 400, code: 'not_a_member' })

    // Database writes first, FGA last, so an FGA failure rolls back the claim delete and audit.
    await tx`DELETE FROM orphan_claims WHERE tenant_id = ${args.tenantId} AND page_id = ${args.pageId}`
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.adminSub}`, action: 'orphan_draft.reassigned', target: `page:${args.pageId}` })
    }
    await writeTuples(fga, [{ user: `user:${args.newOwnerSub}`, relation: 'manage_direct', object: `page:${args.pageId}` }])
    await deleteTuples(fga, [{ user: `user:${args.adminSub}`, relation: 'manage_direct', object: `page:${args.pageId}` }])
  })
  emit({ type: 'orphan_draft.reassigned', tenantId: args.tenantId, actorId: args.adminSub, pageId: args.pageId, newOwner: `user:${args.newOwnerSub}` })
}

export async function orphanDraftsPlugin(app: FastifyInstance) {
  // Every listing emits an event. There is intentionally no general orphan count.
  app.get('/admin/orphan-drafts', async (req) => {
    await requireTenantAdminOr404(app.fga, req.user.sub, req.tenant.id)
    const orphans = await listOrphanDrafts(req.db, app.fga, { tenantId: req.tenant.id, adminSub: req.user.sub })
    emit({ type: 'orphan_draft.enumerated', tenantId: req.tenant.id, actorId: req.user.sub, count: orphans.length })
    return orphans
  })

  // The draft count shown when confirming a member's removal. A sub outside this tenant is 404.
  // Every read is audited, and a failed audit write fails the request.
  app.get<{ Params: { sub: string } }>('/admin/members/:sub/orphanable-draft-count', async (req, reply) => {
    await requireTenantAdminOr404(app.fga, req.user.sub, req.tenant.id)
    const [member] = await req.db.sql<{ sub: string }[]>`SELECT sub FROM members WHERE sub = ${req.params.sub} LIMIT 1`
    if (!member) return problem(reply, 404, 'not_found', 'not found')
    const count = await countOrphanableDrafts(req.db, app.fga, req.params.sub)
    await req.db.tx(async (tx) => {
      await auditIfEntitled(tx, { id: req.tenant.id, plan: req.tenant.plan }, {
        actor: `user:${req.user.sub}`,
        action: 'orphan_draft.removal_count_viewed',
        target: `member:${req.params.sub}`,
        changes: { orphanable_draft_count: { from: null, to: count } },
      })
    })
    emit({ type: 'orphan_draft.removal_count_viewed', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.params.sub, count })
    return { count }
  })

  app.post<{ Params: { pageId: string } }>('/admin/orphan-drafts/:pageId/claim', async (req, reply) => {
    await requireTenantAdminOr404(app.fga, req.user.sub, req.tenant.id)
    const r = await claimOrphanDraft(req.db, app.fga, { tenantId: req.tenant.id, pageId: req.params.pageId, adminSub: req.user.sub, plan: req.tenant.plan })
    return reply.code(201).send(r)
  })

  app.post<{ Params: { pageId: string }; Body: { to?: string } }>('/admin/orphan-drafts/:pageId/reassign', async (req, reply) => {
    await requireTenantAdminOr404(app.fga, req.user.sub, req.tenant.id)
    if (!req.body?.to) return problemFromLegacy(reply, 400, 'to (new owner sub) is required')
    await reassignOrphanDraft(req.db, app.fga, { tenantId: req.tenant.id, pageId: req.params.pageId, adminSub: req.user.sub, newOwnerSub: req.body.to, plan: req.tenant.plan })
    return reply.code(204).send()
  })
}
