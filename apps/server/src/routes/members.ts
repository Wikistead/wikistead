// Member management and invites for the admin console. Management routes are admin-only, checked
// against OpenFGA (tenant#admin) on every request so a demotion takes effect immediately. The
// session's cached role is display-only.
import { camelizeRow } from '../api-case.js'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import type { TenantDb } from '../db/index.js'
import { writeTuples, deleteTuples, isTenantAdmin, check } from '@wikistead/authz'
import { subsWhoCanViewPage } from '../mention-viewers.js'
import { listGroupNames } from './spaces.js'
import { groupSourcesConfigured } from '../auth/group-sources.js'
import { isLastAdmin, lastAdminRefusal } from '../auth/last-admin.js'
import { assertClosingIsSafe, assertNotLastExemptAdmin, anAdminHoldsAKey, memberHasAnotherWayIn, subsWithAnotherWayIn, SSO_FLOOR_REFUSAL, localLoginEnabled } from '../auth/login-methods.js'
import { createInvite, revokeInvite, reissueInvite, hashInviteToken, resolveInviteDoors, type InviteRole } from '../auth/invites.js'
import { destroyMemberSessions, tenantMailLang } from '../auth/session.js'
import { deleteAllFactors } from '../auth/second-factors.js'
import { revokeRecoveryCodes } from '../auth/recovery-codes.js'
import { holdsAConfirmedFactor } from '../auth/factor-policy.js'
import { removeMemberInTx, finishMemberRemoval } from '../auth/member-removal.js'
import { suspendMember, reactivateMember, LastAdminSuspensionError } from '../auth/member-suspension.js'
import { reconcilePendingScimRemovalsIfRegistered } from '../auth/scim-reconcile-seam.js'
import { auditIfEntitled } from '../audit/sink.js'
import { resolveEntitlements } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import { mailBranding } from '../email/branding.js'
import { inviteMessage } from '../email/invite-message.js'
import { resolveInviteLocale } from '../locale.js'
import { tenantBaseUrl, noAddressReason, declaredAddressMismatch } from '../email/base-url.js'
import { tenantCanDeliverMail } from '../email/index.js'
import { takeInviteMailBudget, INVITE_MAIL_WINDOW_S } from '../auth/invite-mail-rate.js'
import { markInviteUndeliverable } from '../email/undeliverable.js'
import { isEmailSuppressedError } from '@wikistead/hooks'
import { noticeSecurityChange } from '../email/security-notice.js'
import { PASSWORD_REMOVED_BY_ADMIN_CLASS } from '../email/security-classes.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { openCursor, sealCursor, sealNext, limitParam } from '../pagination-cursor.js'

// Default page size: small enough to render at once, large enough that most tenants need one request.
export const MEMBERS_PAGE_LIMIT = 50

const ROLES: InviteRole[] = ['admin', 'member']

// Sends 403 and returns false for non-admins so a route can return early.
async function requireTenantAdmin(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  if (await isTenantAdmin(req.server.fga, req.user.sub, req.tenant.id)) return true
  await problem(reply, 403, 'admin_required', 'admin only')
  return false
}

// Re-exported for existing importers.
export { sweepMemberDirectGrants } from '../auth/member-removal.js'

/** How many pending invitations one response may carry. */
export const INVITES_PAGE_LIMIT = 100

// 429 for a spent invitation-mail budget (a fixed one-hour window). The invite link itself is never
// refused, so an admin can still copy it and send it by hand.
function refuseInviteMail(reply: import('fastify').FastifyReply) {
  return tooManyRequests(reply, { code: 'invite_rate_limited', retryAfterS: INVITE_MAIL_WINDOW_S, detail: 'too many invitation emails were sent in the last hour; try again in an hour; for an invitation that already exists, issue a new link from the invitation list and share it yourself' })
}

// The invitation mail for both first send and reissue. `language` is the inviter's UI language.
async function inviteMail(req: FastifyRequest, a: { url: string; expiresAt: Date; language: unknown }) {
  const [inviter] = await req.db.sql<{ name: string | null; locale: string | null; ui_locale: string | null }[]>`
    SELECT COALESCE(display_name_override, display_name) AS name, locale, ui_locale FROM members WHERE sub = ${req.user.sub}`
  return inviteMessage({
    lang: resolveInviteLocale({ workspaceLang: await tenantMailLang(req.db), inviter, shown: a.language }),
    branding: await mailBranding(req.db, req.tenant.plan), baseUrl: new URL(a.url).origin, slug: req.tenant.slug,
    inviterName: inviter?.name ?? null, url: a.url, expiresAt: a.expiresAt,
  })
}

// The only way an invitation is mailed, so "sent" is decided and recorded in one place. True only when a
// transport accepted the message: `last_emailed_at` is stamped and the UI says "emailed" on nothing else.
// `mailOn` is `tenantCanDeliverMail`, asked by the caller before it spends the mail budget.
async function sendInvite(
  req: FastifyRequest,
  a: { mailOn: boolean; to: string; url: string; expiresAt: Date; language: unknown; row: { tokenHash: string } | { id: string } },
): Promise<boolean> {
  if (!a.mailOn) return false
  try {
    // The tenant's email driver, with app.email as the fallback.
    const { resolveTenantEmailDriver } = await import('@wikistead/hooks')
    await resolveTenantEmailDriver({ tenantId: req.tenant.id, plan: req.tenant.plan, kind: 'invite' }, req.server.email).send({
      to: a.to,
      ...await inviteMail(req, a),
    })
    await ('id' in a.row
      ? req.db.sql`UPDATE invites SET last_emailed_at = now() WHERE id = ${a.row.id}`
      : req.db.sql`UPDATE invites SET last_emailed_at = now() WHERE token_hash = ${a.row.tokenHash}`)
    return true
  } catch (err) {
    // Suppressed address: mark the invite undeliverable (a later delivery clears it). The link stays valid.
    if (isEmailSuppressedError(err)) await markInviteUndeliverable(req.db.sql, req.server.valkey, req.tenant.id, a.row).catch((e: unknown) => req.log.warn({ err: e }, 'invite undeliverable mark failed'))
    req.log.warn({ err }, 'invite email send failed — the link is still valid')
    return false
  }
}

// The client's `type="email"` check does not run (the field is submitted from a button outside any form),
// and a bad address would create an unacceptable invite and spend mail budget. Deliberately loose,
// (looser than RFC 5322 on purpose): one `@`, a non-empty local part, a dotted domain, no whitespace.
function isPlausibleInviteEmail(value: string): boolean {
  if (value === '' || /\s/.test(value)) return false
  const at = value.indexOf('@')
  if (at <= 0 || at !== value.lastIndexOf('@')) return false
  const local = value.slice(0, at)
  const domain = value.slice(at + 1)
  if (!local || !domain) return false
  const dot = domain.indexOf('.')
  return dot > 0 && dot < domain.length - 1
}

function refuseInviteEmailFormat(reply: import('fastify').FastifyReply) {
  return problem(reply, 400, 'invite_email_invalid', 'invite email address looks malformed')
}

// members.id is a lowercase uuid, and anything else is a 404.
const MEMBER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Matches the web client's `MEMBER_STATUS_REQUEST_CAP`. Larger requests are refused whole. */
export const MEMBER_STATUS_MAX_IDS = 200

/**
 * Search workspace members outside a page context. Admin-only, like the roster. Email can match but
 * is never returned.
 */
export async function findPeople(
  db: TenantDb, fga: OpenFgaClient, args: { tenantId: string; callerSub: string; q: string; limit: number },
): Promise<{ sub: string; displayName: string | null }[]> {
  if (!(await isTenantAdmin(fga, args.callerSub, args.tenantId))) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  const like = `%${args.q.trim().replace(/[\\%_]/g, '\\$&')}%`
  const rows = await db.sql<{ sub: string; display_name: string | null }[]>`
    SELECT sub, display_name FROM members
     WHERE deactivated_at IS NULL AND (display_name ILIKE ${like} OR sub ILIKE ${like} OR email ILIKE ${like})
     ORDER BY COALESCE(display_name, sub), sub LIMIT ${args.limit}`
  return rows.map((r) => ({ sub: r.sub, displayName: r.display_name }))
}

export async function membersPlugin(app: FastifyInstance) {
  // ── Members ────────────────────────────────────────────────────────────────
  app.get<{ Querystring: { limit?: string; cursor?: string; q?: string } }>('/members', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    // Status columns for the console: has_password (existence only, never the hash), identity_source,
    // and deactivated_at. Suspended members stay listed because they still occupy a seat.
    //
    // Keyset paging on (created_at, sub): rows are added while someone pages, and created_at is not
    // unique after a bulk import. Search runs on the server so it covers every page, including ones not
    // fetched ones. Matching on email is fine here because the console already shows it.
    const q = (req.query as { q?: string } | undefined)?.q?.trim() ?? ''
    const rawLimit = Number.parseInt((req.query as { limit?: string } | undefined)?.limit ?? '', 10)
    const limit = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : MEMBERS_PAGE_LIMIT))
    const cursor = openCursor((req.query as { cursor?: string } | undefined)?.cursor, req.tenant.id, 'members')
    const at = cursor?.indexOf('|') ?? -1
    // The cursor holds an epoch numeric. An ISO string stops at milliseconds while
    // created_at has microseconds, which would repeat or skip rows at page boundaries. Same format as
    // `/spaces`.
    const after = cursor && at > 0 ? { at: cursor.slice(0, at), sub: cursor.slice(at + 1) } : null
    const rows = await req.db.sql<
      {
        sub: string; email: string | null; display_name: string | null; picture_url: string | null
        role: string; groups: string[] | null; created_at: Date
        identity_source: string; deactivated_at: Date | null; deactivation_reason: string | null; has_password: boolean
        has_factor: boolean; mail_undeliverable: boolean; cursor_at: string; pending_scim_removal_at: Date | null
      }[]
    >`SELECT m.sub, m.email, m.display_name, m.picture_url, m.role, m.groups, m.created_at,
             -- read as text so the driver does not round it
             extract(epoch from m.created_at)::text AS cursor_at,
             -- the suspension reason decides whether the console offers to undo it
             m.identity_source, m.deactivated_at, m.deactivation_reason, (lc.member_sub IS NOT NULL) AS has_password,
             -- the timestamp only, never the reason or how many administrators remain
             m.pending_scim_removal_at,
             -- existence only, so the console does not offer to reset a member with no factor
             ${holdsAConfirmedFactor(req.db)} AS has_factor,
             -- whether mail bounced, without the reason or source
             (m.mail_undeliverable_at IS NOT NULL) AS mail_undeliverable
      FROM members m
      LEFT JOIN local_credentials lc ON lc.tenant_id = m.tenant_id AND lc.member_sub = m.sub
      WHERE TRUE
        ${q ? req.db.sql`AND (m.display_name ILIKE ${'%' + q + '%'} OR m.email ILIKE ${'%' + q + '%'} OR m.sub ILIKE ${'%' + q + '%'})` : req.db.sql``}
        ${after ? req.db.sql`AND (m.created_at, m.sub) > (to_timestamp(${after.at}::numeric), ${after.sub})` : req.db.sql``}
      ORDER BY m.created_at, m.sub
      LIMIT ${limit + 1}`
    // one row past the limit answers "is there more" without a second count query
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    // identity_source does not tell whether removing a password would lock the member out (providers
    // can be linked or deleted later). Computed the same way DELETE password-setup checks it.
    const anotherWayIn = await subsWithAnotherWayIn(req.db, req.tenant, page.map((m) => m.sub))
    return {
      members: page.map(({ cursor_at: _drop, ...m }) => ({ ...camelizeRow(m), hasAnotherWayIn: anotherWayIn.has(m.sub) })),
      nextCursor: hasMore && last ? sealCursor(`${last.cursor_at}|${last.sub}`, req.tenant.id, 'members') : null,
    }
  })

  // Tenant-wide group names for assigning tenant roles, since the space-scoped list needs a space. Names
  // only: group ids are derived on the server by group-sync.ts. Shares its query with spaces.ts.
  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/admin/groups', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    const limit = Number.parseInt(req.query.limit ?? '', 10)
    return listGroupNames(req.db, {
      ...(Number.isFinite(limit) ? { limit } : {}), ...(req.query.cursor ? { cursor: req.query.cursor } : {}),
    })
  })

  // Drives the tenant-wide banner. Open to every member, since the pending member may be the only
  // admin. Returns a single boolean, never a count or a member.
  app.get('/members/pending-notice', async (req) => {
    const [row] = await req.db.sql<{ any: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM members WHERE pending_scim_removal_at IS NOT NULL) AS any`
    return { pending: row?.any ?? false }
  })

  // Whether the workspace has any group source. Open to every member because space managers who are
  // not tenant admins also see group grants. Display only.
  app.get('/members/group-sources', async (req) => ({ available: await groupSourcesConfigured(req.db) }))

  // Resolve author subs to display identities for any member (guests get 401). Only members who
  // customized their name or avatar are returned, so a missing sub does not reveal whether it is a
  // member. Never returns email, role or session data.
  app.post<{ Body: { subs?: string[] } }>('/members/identities', async (req, reply) => {
    const raw = Array.isArray(req.body?.subs) ? req.body.subs : null
    if (!raw) return problemFromLegacy(reply, 400, 'subs required')
    // Guest and anonymous pseudonyms never reach the query.
    if (raw.length > 200) return problemFromLegacy(reply, 400, 'too many subs (max 200)')
    const subs = [...new Set(raw.map(String).filter((s) => s && !s.startsWith('guest:') && !s.startsWith('anon:')))]
    if (subs.length === 0) return { identities: {} }
    const rows = await req.db.sql<{ sub: string; display_name: string | null; display_name_override: string | null; avatar_image_key: string | null }[]>`
      SELECT sub, display_name, display_name_override, avatar_image_key FROM members
      WHERE sub = ANY(${subs}) AND (display_name_override IS NOT NULL OR avatar_image_key IS NOT NULL)`
    const identities: Record<string, { displayName: string | null; hasAvatar: boolean }> = {}
    for (const r of rows) identities[r.sub] = { displayName: r.display_name_override ?? r.display_name ?? null, hasAvatar: r.avatar_image_key != null }
    return { identities }
  })

  // The member card a body mention links to. Any member may read it (guests get 401). Only the
  // display name and avatar flag. 404 for anything that is not an active member of this tenant.
  app.get<{ Params: { id: string } }>('/members/card/:id', async (req, reply) => {
    if (!MEMBER_ID.test(req.params.id)) return problem(reply, 404, 'not_found', 'not found')
    const [row] = await req.db.sql<{ id: string; sub: string; display_name: string | null; display_name_override: string | null; avatar_image_key: string | null }[]>`
      SELECT id, sub, display_name, display_name_override, avatar_image_key FROM members
      WHERE id = ${req.params.id.toLowerCase()} AND deactivated_at IS NULL LIMIT 1`
    if (!row) return problem(reply, 404, 'not_found', 'not found')
    return { id: row.id, sub: row.sub, displayName: row.display_name_override ?? row.display_name ?? null, hasAvatar: row.avatar_image_key != null }
  })

  // Resolves body mentions for the editor. `live` lists active members of this tenant. With `pageId`,
  // `canView` lists those who can view the page, for the "not notified" hint. The caller must be able
  // to view the page too, and mention autocomplete already omits the same people.
  app.post<{ Body: { ids?: unknown; pageId?: unknown } }>('/members/status', async (req, reply) => {
    const raw = Array.isArray(req.body?.ids) ? req.body.ids : null
    if (!raw) return problemFromLegacy(reply, 400, 'ids required')
    if (raw.length > MEMBER_STATUS_MAX_IDS) return problemFromLegacy(reply, 400, `too many ids (max ${MEMBER_STATUS_MAX_IDS})`)
    const ids = [...new Set(raw.filter((x): x is string => typeof x === 'string' && MEMBER_ID.test(x)).map((x) => x.toLowerCase()))]
    const pageId = typeof req.body?.pageId === 'string' ? req.body.pageId : null
    if (pageId && !(await check(app.fga, `user:${req.user.sub}`, 'view', { type: 'page', id: pageId }))) {
      return problem(reply, 404, 'not_found', 'not found')
    }
    const rows = ids.length
      ? await req.db.sql<{ id: string; sub: string }[]>`SELECT id, sub FROM members WHERE id = ANY(${ids}) AND deactivated_at IS NULL`
      : []
    const out: { live: string[]; canView?: string[] } = { live: rows.map((r) => r.id) }
    if (pageId) {
      const viewers = await subsWhoCanViewPage(app.fga, pageId, rows.map((r) => r.sub))
      out.canView = rows.filter((r) => viewers.has(r.sub)).map((r) => r.id)
    }
    return out
  })

  // Change a member's role. The FGA write happens inside the transaction, so its failure rolls the
  // role change back. The last admin cannot be demoted.
  app.patch<{ Params: { sub: string }; Body: { role?: string; confirm?: boolean } }>('/members/:sub', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    const role = req.body?.role
    if (role !== 'admin' && role !== 'member') return problemFromLegacy(reply, 400, 'invalid role')

    const [existing] = await req.db.sql<[{ role: string; deactivated_at: Date | null }?]>`
      SELECT role, deactivated_at FROM members WHERE sub = ${req.params.sub}`
    if (!existing) return problem(reply, 404, 'not_found', 'member not found')
    // Refused while suspended: a promotion would write `tenant#admin` and restore a tuple the
    // suspension removed. The change can be made after reactivation.
    if (existing.deactivated_at) {
      return problem(reply, 409, 'member_suspended', 'this member is suspended — bring them back before changing their role')
    }
    if (existing.role === role) return { ok: true } // no-op

    if (existing.role === 'admin' && role === 'member') {
      // Check the last-admin rule first so a single-admin tenant gets the clearer refusal.
      if (await isLastAdmin(req.db.sql, req.params.sub)) {
        const refusal = await lastAdminRefusal(req.db.sql)
        return problem(reply, 409, refusal.code, refusal.error)
      }
      // The last-admin rule counts admins, whether or not they can sign in. Demoting the only admin with a
      // password could leave no one able to administer, so both sign-in checks also run. The SSO-exempt
      // check comes first, and each can return its own confirm_required.
      await assertNotLastExemptAdmin(req.db, req.tenant, req.params.sub, !!req.body?.confirm)
      await assertClosingIsSafe(req.db, req.tenant, { demoting: req.params.sub }, { confirm: req.body?.confirm })
    }

    await req.db.tx(async (tx) => {
      // A manual change resets admin_origin, or the group-mapping sweep could later revoke an admin
      // that was appointed by hand.
      await tx`UPDATE members SET role = ${role}, admin_origin = 'manual', updated_at = now() WHERE sub = ${req.params.sub}`
      const adminTuple = [{ user: `user:${req.params.sub}`, relation: 'admin', object: `tenant:${req.tenant.id}` }]
      if (role === 'admin') await writeTuples(req.server.fga, adminTuple)
      else await deleteTuples(req.server.fga, adminTuple)
      await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'member.role_changed', target: `user:${req.params.sub}` })
    })
    emit({ type: 'member.role_changed', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.params.sub, role })
    // A promotion can unblock pending SCIM removals. A demotion cannot.
    if (role === 'admin') await reconcilePendingScimRemovalsIfRegistered({ db: req.db, fga: req.server.fga, valkey: req.server.valkey }, req.tenant)
    return { ok: true }
  })

  // Suspend and reactivate, also for tenants without SCIM. Shares the logic with directory
  // suspension, with only the recorded reason differing.
  app.post<{ Params: { sub: string }; Querystring: { confirm?: string } }>('/members/:sub/suspend', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    // Self-suspension is refused even when another admin exists. The last-admin guard does not cover it.
    if (req.params.sub === req.user.sub) {
      return problem(reply, 409, 'self_suspend', 'you cannot suspend yourself')
    }
    try {
      // suspendMember runs the sign-in safety checks. No body, so `confirm` is a query parameter as
      // in DELETE /members/:sub.
      const outcome = await suspendMember(
        { db: req.db, fga: app.fga, valkey: app.valkey }, req.tenant, req.params.sub,
        { reason: 'admin', actor: `user:${req.user.sub}`, confirm: req.query?.confirm === '1' },
      )
      if (outcome === 'notMember') return problem(reply, 404, 'not_found', 'member not found')
      return reply.code(200).send({ suspended: true, alreadySuspended: outcome === 'already' })
    } catch (err) {
      if (err instanceof LastAdminSuspensionError) {
        return problem(reply, 409, err.code, err.message)
      }
      throw err
    }
  })

  app.post<{ Params: { sub: string } }>('/members/:sub/reactivate', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    // Only admin suspensions can be undone here. Directory removals are undone in the IdP, and plan
    // freezes by upgrading.
    const r = await reactivateMember(
      { db: req.db, fga: app.fga, valkey: app.valkey }, req.tenant, req.params.sub,
      { allow: ['admin'], actor: `user:${req.user.sub}` },
    )
    if (r === 'notMember') return problem(reply, 404, 'not_found', 'member not found')
    if (r === 'notYours') {
      return problem(reply, 409, 'not_your_suspension', 'this member was not suspended from here — a directory removal is undone in the directory, and a plan freeze by upgrading')
    }
    if (r === 'seatLimit') {
      return problem(reply, 409, 'seat_limit', 'no seat is free for this member')
    }
    return reply.code(200).send({ reactivated: true })
  })

  // Remove a member's password. Otherwise a member dropped from the SSO exemption list could still
  // sign in with it while the IdP is down. Not gated on the password sign-in setting, so a tenant that
  // turned it off can still clear existing credentials.
  app.delete<{ Params: { sub: string } }>('/members/:sub/password-setup', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    const sub = req.params.sub
    const [member] = await req.db.sql<[{ sub: string }?]>`
      SELECT sub FROM members WHERE sub = ${sub}`
    if (!member) return problem(reply, 404, 'not_found', 'member not found')
    const [cred] = await req.db.sql<[{ member_sub: string }?]>`
      SELECT member_sub FROM local_credentials WHERE member_sub = ${sub}`
    if (!cred) return problem(reply, 404, 'no_password_entrance', 'this member has no password entrance')

    // Refuse if this is the member's only way in. identity_source is not reliable for this because
    // providers can be linked or deleted later.
    if (!(await memberHasAnotherWayIn(req.db, req.tenant, sub))) {
      return problem(reply, 409, 'last_way_in', 'this is the only way this member can sign in — suspend them instead of removing their password')
    }

    // With SSO required, an exempt admin must still hold a password for IdP outages. An exempt
    // non-admin does not count. Same error code as the exemption-list guard.
    const [pref] = await req.db.sql<[{ sso_required: boolean }?]>`SELECT sso_required FROM tenant_login_prefs LIMIT 1`
    if (pref?.sso_required) {
      if (!(await anAdminHoldsAKey(req.db, { exemptOnly: true, without: sub }))) {
        return problem(reply, 409, 'sso_exemption_required', SSO_FLOOR_REFUSAL.needAnExemptAdmin)
      }
    }

    await req.db.tx(async (tx) => {
      await tx`DELETE FROM local_credentials WHERE member_sub = ${sub}`
      // Pending setup tokens would recreate the credential (password-reset.ts inserts when none exists).
      await tx`DELETE FROM password_resets WHERE member_sub = ${sub}`
      // Second factors guarded the removed password and must not carry over to a future credential.
      await tx`DELETE FROM member_factors WHERE member_sub = ${sub}`
      // Revoke recovery codes too, or they could later remove a newly enrolled factor.
      await tx`UPDATE member_recovery_codes SET revoked_at = now()
               WHERE member_sub = ${sub} AND used_at IS NULL AND revoked_at IS NULL`
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'member.password_removed', target: `member:${sub}`,
      })
      // Notify the member. No device info: the request came from the admin's browser.
      await noticeSecurityChange(tx, { tenantId: req.tenant.id, memberSub: sub, class: PASSWORD_REMOVED_BY_ADMIN_CLASS },
        (err, msg) => req.log.warn({ err }, msg))
    })
    // Sessions are not tracked per credential, so all of the member's sessions end.
    await destroyMemberSessions(app.valkey, req.tenant.id, sub)
    emit({ type: 'member.password_removed', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: sub })
    return reply.code(200).send({ removed: true })
  })

  /**
   * Clear a member's second factors so they can enrol again after losing a device. Hands out no
   * recovery link, which would bypass the factor, so the member signs in normally and re-enrols.
   * Not entitlement-gated, so no edition can lock members out permanently.
   */
  app.delete<{ Params: { sub: string } }>('/members/:sub/factors', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    const sub = req.params.sub
    const [member] = await req.db.sql<[{ sub: string }?]>`SELECT sub FROM members WHERE sub = ${sub}`
    if (!member) return problem(reply, 404, 'not_found', 'member not found')

    // Not on yourself: `DELETE /me/factors/:id` requires the factor's code, and this would skip it.
    if (sub === req.user.sub) {
      return problem(reply, 409, 'reset_self', 'remove your own factors from your account settings, where the factor is asked to prove itself')
    }

    let revokedCodes = 0
    const removed = await req.db.tx(async (tx) => {
      // Shared with member deletion and password removal. The cast adapts tx to the `{ sql }` shape.
      const n = await deleteAllFactors({ sql: tx } as never, sub, { send: true })
      // Old recovery codes could otherwise remove the next enrolled factor.
      revokedCodes = await revokeRecoveryCodes({ sql: tx } as never, sub)
      // Audited even when nothing was removed.
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'member.factors_reset', target: `member:${sub}`,
      })
      return n
    })
    // End sessions so a lost device cannot keep the account.
    await destroyMemberSessions(app.valkey, req.tenant.id, sub)
    emit({ type: 'member.factors_reset', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: sub, count: removed, reason: 'admin' })
    if (revokedCodes > 0) {
      emit({
        type: 'member.recovery_codes_revoked', tenantId: req.tenant.id, actorId: req.user.sub,
        targetSub: sub, reason: 'admin_reset',
      })
    }
    return reply.code(200).send({ removed })
  })

  // Give an existing member a password (also IdP members, e.g. for an emergency access account). A password
  // invite would create a second identity instead. Audited, since the IdP stops being the only authority.
  app.post<{ Params: { sub: string } }>('/members/:sub/password-setup', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    // Tenant- and deployment-level checks run before any per-member check, so every member gets the
    // same answer and the response reveals nothing about the chosen member. Same code as the invite route.
    if (!(await localLoginEnabled(req.db))) {
      return problem(reply, 400, 'local_login_disabled', 'password sign-in is off for this tenant — turn it on before setting one up')
    }
    // A missing deployment address is named openly, since it is the same for every member. Checking it
    // first also avoids minting a token for a link that cannot be built.
    const address = await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug })
    if (!address.url) {
      req.log.warn({ tenantId: req.tenant.id, ranOut: address.ranOut }, `password setup: ${noAddressReason(address)}`)
      return problem(reply, 400, 'deployment_has_no_address', 'this deployment has no address to build a link with')
    }
    const [member] = await req.db.sql<[{ sub: string }?]>`SELECT sub FROM members WHERE sub = ${req.params.sub}`
    if (!member) return problem(reply, 404, 'not_found', 'member not found')
    const { mintPasswordSetup } = await import('../auth/password-reset.js')
    const minted = await mintPasswordSetup(req.db, req.params.sub)
    // One answer for both per-member refusals: no address, or the address is another member's sign-in
    // name. An existing password is not a refusal, since the link then works as a reset.
    if (!minted) return problem(reply, 400, 'password_setup_unavailable', 'this member cannot be given a password entrance')
    const setupUrl = `${address.url}/reset-password?token=${minted.token}`
    // Granting a password changes who can authenticate. Reissuing a link does not, so it reuses the
    // member-initiated reset event.
    const action = minted.reissue ? 'member.password_reset_requested' : 'member.password_enabled'
    await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, {
      actor: `user:${req.user.sub}`, action, target: `member:${req.params.sub}`,
    })).catch((err: unknown) => req.log.warn({ err }, 'password-setup audit failed'))
    emit(minted.reissue
      ? { type: 'member.password_reset_requested', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.params.sub }
      : { type: 'member.password_enabled', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.params.sub })
    return reply.code(201).send({ setupUrl, email: minted.email, reissue: minted.reissue })
  })

  // Remove a member and end their sessions immediately. The last admin cannot be removed.
  app.delete<{ Params: { sub: string }; Querystring: { confirm?: string } }>('/members/:sub', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    const [existing] = await req.db.sql<[{ role: string; groups: string[] }?]>`
      SELECT role, groups FROM members WHERE sub = ${req.params.sub}`
    if (!existing) return problem(reply, 404, 'not_found', 'member not found')
    if (existing.role === 'admin' && (await isLastAdmin(req.db.sql, req.params.sub))) {
      const refusal = await lastAdminRefusal(req.db.sql)
      return problem(reply, 409, refusal.code, refusal.error)
    }
    // Same sign-in safety checks as demotion and suspension.
    if (existing.role === 'admin') {
      const confirmed = req.query?.confirm === '1'
      await assertNotLastExemptAdmin(req.db, req.tenant, req.params.sub, confirmed)
      await assertClosingIsSafe(req.db, req.tenant, { deactivating: req.params.sub }, { confirm: confirmed })
    }

    // The transaction is shared with leave and erasure (see auth/member-removal.ts).
    const target = { sub: req.params.sub, role: existing.role, groups: existing.groups }
    const deps = { fga: req.server.fga, valkey: req.server.valkey, searchDriver: req.server.searchDriver }
    const state = await req.db.tx((tx) => removeMemberInTx(tx, req.server.fga, req.tenant, target, { auditActor: `user:${req.user.sub}` }))
    await finishMemberRemoval(req.db, deps, req.tenant, req.params.sub, state)
    const revokedKeyIds = state.revokedKeyIds
    for (const keyId of revokedKeyIds) emit({ type: 'api_key.revoked', tenantId: req.tenant.id, keyId, actorId: req.user.sub })
    emit({ type: 'member.removed', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.params.sub })
    return reply.code(204).send()
  })

  // ── Invites ──────────────────────────────────────────────────────────────
  // Keep paging comments inside handlers: the unbounded-list-ledger test scans the text between
  // route registrations.
  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/members/invites', async (req, reply) => {
    // Paged. The position is an epoch numeric so microseconds survive (a truncated timestamp would
    // skip rows in a DESC walk), and `id` breaks ties from bulk invites.
    if (!(await requireTenantAdmin(req, reply))) return
    const asked = Number.parseInt(req.query.limit ?? '', 10)
    const limit = Math.min(500, Math.max(1, Number.isFinite(asked) ? asked : INVITES_PAGE_LIMIT))
    const invCursor = openCursor(req.query.cursor, req.tenant.id, 'member-invites')
    const bar = invCursor?.indexOf('|') ?? -1
    const after = invCursor && bar > 0
      ? { at: invCursor.slice(0, bar), id: invCursor.slice(bar + 1) } : null
    const rows = await req.db.sql<
      { id: string; email: string | null; role: string; invited_by: string; expires_at: Date; created_at: Date; last_emailed_at: Date | null; mail_undeliverable: boolean; cursor_at: string; token_hash: string }[]
    >`SELECT id, email, role, invited_by, expires_at, created_at, last_emailed_at, token_hash,
             -- the flag only, not the timestamp or reason
             (mail_undeliverable_at IS NOT NULL) AS mail_undeliverable,
             extract(epoch from created_at)::text AS cursor_at
        FROM invites WHERE status = 'pending' AND expires_at > now()
          ${after ? req.db.sql`AND (created_at, id) < (to_timestamp(${after.at}::numeric), ${after.id})` : req.db.sql``}
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit + 1}`
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    // Whether the wrong-code budget is spent, so the admin knows to reissue. The hash is not returned.
    const { inviteAddressCodeLocked } = await import('../auth/invite-address-proof.js')
    const locked = await Promise.all(page.map((r) => inviteAddressCodeLocked(app.valkey, req.tenant.id, r.token_hash).catch(() => false)))
    return {
      invites: page.map(({ cursor_at: _drop, token_hash: _hash, ...r }, i) => ({ ...camelizeRow(r), codeLocked: locked[i] })),
      nextCursor: hasMore && last ? sealCursor(`${last.cursor_at}|${last.id}`, req.tenant.id, 'member-invites') : null,
    }
  })

  // Create an invite. Email is best effort. The link is always returned and `emailed` is true only when
  // a mail transport accepted the message.
  app.post<{ Body: { email?: string; role?: string; roleId?: string | null; kind?: string; language?: string } }>('/members/invites', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    const role = (req.body?.role ?? 'member') as InviteRole
    if (!ROLES.includes(role)) return problemFromLegacy(reply, 400, 'invalid role')
    const kind = req.body?.kind === 'local' ? 'local' as const : 'oidc' as const
    const email = req.body?.email?.trim() || null
    // Before the mail budget, so a malformed address spends nothing.
    if (email && !isPlausibleInviteEmail(email)) return refuseInviteEmailFormat(reply)
    // Refuse invites into a tenant with no usable sign-in method, where the admin can still fix the
    // settings. The invitee would otherwise hit a 404.
    {
      const doors = await resolveInviteDoors(req.db, req.tenant, { email, operatorIssued: false })
      if (!doors.password && doors.connections.length === 0) {
        // Password sign-in is on but needs an address, so "no sign-in method" would mislead.
        if (doors.passwordNeedsAddress) {
          return problem(reply, 400, 'invite_email_required', 'an invitation to this workspace needs an email address — with password sign-in it becomes the sign-in name')
        }
        return problem(reply, 400, 'no_way_in', 'this workspace has no sign-in method an invited person could use — enable password sign-in or connect an identity provider first')
      }
    }
    // Without a mail transport nothing is sent, so nothing is counted or marked as sent.
    const mailOn = tenantCanDeliverMail(req.tenant, req.server.email)
    // Per-tenant and per-admin hourly mail budget, checked before anything is written.
    if (email && mailOn && !(await takeInviteMailBudget(app.valkey, req.tenant.id, req.user.sub))) return refuseInviteMail(reply)

    // The seat cap is enforced on accept. Here it only produces `seatWarning`.
    let token: string
    let expiresAt: Date
    let seatWarning = false
    try {
      ;({ token, expiresAt, seatWarning } = await createInvite(req.db, { tenantId: req.tenant.id, plan: req.tenant.plan, seatQuantity: req.tenant.seatQuantity, invitedBy: req.user.sub, email, role, roleId: req.body?.roleId ?? null, kind }))
    } catch (e) {
      // Surface 400s (e.g. a local invite without email) with their reason.
      const err = e as { statusCode?: number; code?: string; message?: string }
      if (err.statusCode === 400) return problem(reply, 400, err.code ?? 'bad_request', err.message ?? 'invalid invite')
      return problemFromLegacy(reply, 500, 'could not create invite')
    }

    // Built from the declared address, never the spoofable Host header. Without one, the invite still
    // exists but has no link until WKS_PUBLIC_BASE_URL or a custom domain is set and it is reissued.
    const address = await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug })
    const inviteUrl = address.url ? `${address.url}/invite?token=${token}` : null
    if (!address.url) req.log.warn({ tenantId: req.tenant.id, ranOut: address.ranOut }, `invite create: ${noAddressReason(address)}`)
    // A host mismatch is reported to the admin and logged, and the link still uses the declared address.
    const addressMismatch = declaredAddressMismatch(address, req.headers.host)
    if (addressMismatch) req.log.warn({ tenantId: req.tenant.id, ...addressMismatch, source: address.source }, 'invite create: the declared workspace address names a different host than the one serving this request')

    const emailed = email && inviteUrl
      ? await sendInvite(req, { mailOn, to: email, url: inviteUrl, expiresAt, language: req.body?.language, row: { tokenHash: hashInviteToken(token) } })
      : false
    emit({ type: 'invite.created', tenantId: req.tenant.id, actorId: req.user.sub, role })
    return reply.code(201).send({ inviteUrl, emailed, seatWarning, ...(addressMismatch ? { addressMismatch } : {}) })
  })

  // Reissue a pending invite's link, e.g. when no mail is configured. `email: true` also sends it. The
  // link is returned either way. Tokens are hashed at rest, so the old link always stops working.
  app.post<{ Params: { id: string }; Body: { email?: boolean; language?: string } }>('/members/invites/:id/reissue', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    // Check the budget before minting, since minting revokes the old link.
    const mailOn = tenantCanDeliverMail(req.tenant, req.server.email)
    if (req.body?.email === true && mailOn && !(await takeInviteMailBudget(app.valkey, req.tenant.id, req.user.sub))) return refuseInviteMail(reply)
    const reissued = await reissueInvite(req.db, req.params.id)
    if (!reissued) return problem(reply, 404, 'not_found', 'invite not found or not pending')

    // Declared address, never the Host header.
    const address = await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug })
    const inviteUrl = address.url ? `${address.url}/invite?token=${reissued.token}` : null
    if (!address.url) req.log.warn({ tenantId: req.tenant.id, ranOut: address.ranOut }, `invite reissue: ${noAddressReason(address)}`)

    const emailed = req.body?.email === true && reissued.email && inviteUrl
      ? await sendInvite(req, { mailOn, to: reissued.email, url: inviteUrl, expiresAt: reissued.expiresAt, language: req.body?.language, row: { id: req.params.id } })
      : false
    // Not `invite.created`: no new invitation or seat.
    await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, {
      actor: `user:${req.user.sub}`, action: 'invite.reissued', target: `invite:${req.params.id}`,
    })).catch((err: unknown) => req.log.warn({ err }, 'invite reissue audit failed'))
    emit({ type: 'invite.reissued', tenantId: req.tenant.id, actorId: req.user.sub, emailed })
    return reply.code(200).send({ inviteUrl, emailed, previousLinkRevoked: true, expiresAt: reissued.expiresAt })
  })

  app.delete<{ Params: { id: string } }>('/members/invites/:id', async (req, reply) => {
    if (!(await requireTenantAdmin(req, reply))) return
    const ok = await revokeInvite(req.db, req.params.id)
    if (!ok) return problem(reply, 404, 'not_found', 'invite not found or not pending')
    emit({ type: 'invite.revoked', tenantId: req.tenant.id, actorId: req.user.sub })
    return reply.code(204).send()
  })
}
