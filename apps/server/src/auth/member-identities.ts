// member_identities gives a member another way to sign in without creating a second member.
// Login reads it (routes/auth.ts), and account settings and admin routes write it.
import type { TenantDb } from '../db/index.js'
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import {
  resolveLoginConnections, connectionAdmitsSubject, memberHasAnotherWayIn, localLoginEnabled, loginMethodCeiling,
} from './login-methods.js'
import { resolveSsoStance, isSsoExempt } from './sso-stance.js'
import { revokeMemberConnectionSlice } from './group-sync.js'
import { auditIfEntitled } from '../audit/sink.js'
import { noticeSecurityChange, sendsNotice, type NoticeChoice } from '../email/security-notice.js'
import { IDENTITY_LINKED_CLASS, IDENTITY_UNLINKED_CLASS, IDENTITY_UNLINKED_BY_ADMIN_CLASS } from '../email/security-classes.js'
import { destroyMemberSessions } from './session.js'

/**
 * The stored link for (tenant, connection, external subject), if any. Read it with the raw external
 * subject, before any connection prefix, and always prefer it to the minted subject, even when that
 * subject belongs to another live member.
 */
export async function findMemberIdentityLink(
  db: TenantDb,
  tenantId: string,
  connectionId: string,
  externalSubject: string,
): Promise<string | null> {
  const [row] = await db.sql<{ member_sub: string }[]>`
    SELECT member_sub FROM member_identities
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId} AND external_subject = ${externalSubject}
    LIMIT 1`
  return row?.member_sub ?? null
}

/** The connections a member has linked. */
export async function listLinkedConnectionIds(db: TenantDb, tenantId: string, memberSub: string): Promise<string[]> {
  const rows = await db.sql<{ connection_id: string }[]>`
    SELECT connection_id FROM member_identities WHERE tenant_id = ${tenantId} AND member_sub = ${memberSub}`
  return rows.map((r) => r.connection_id)
}

/**
 * One member's links for the admin view, oldest first. `external_subject` is never disclosed. `id` is
 * the list key because a member can hold two links to the same connection.
 */
export interface MemberIdentityLinkRow {
  id: string
  connectionId: string
  linkedAt: Date
}

export async function listMemberIdentityLinksForAdmin(
  db: TenantDb, tenantId: string, memberSub: string,
): Promise<MemberIdentityLinkRow[]> {
  const rows = await db.sql<{ id: string; connection_id: string; created_at: Date }[]>`
    SELECT id, connection_id, created_at FROM member_identities
    WHERE tenant_id = ${tenantId} AND member_sub = ${memberSub}
    ORDER BY created_at ASC`
  return rows.map((r) => ({ id: r.id, connectionId: r.connection_id, linkedAt: r.created_at }))
}

/**
 * Display name for a connection, including disabled ones. Links only reference OIDC connections or
 * `'platform'`. Null means the connection was deleted.
 */
export interface NamedConnection {
  kind: 'oidc' | 'platform'
  label: string | null
  brand: string | null
}

export async function nameConnectionForAdmin(db: TenantDb, connectionId: string): Promise<NamedConnection | null> {
  if (connectionId === 'platform') return { kind: 'platform', label: null, brand: null }
  const [row] = await db.sql<{ label: string | null; preset: string | null }[]>`
    SELECT label, preset FROM tenant_oidc WHERE id = ${connectionId} LIMIT 1`
  if (!row) return null
  return { kind: 'oidc', label: row.preset ? null : row.label, brand: row.preset }
}

/**
 * Write a link. `externalSubject` and `memberSub` must come from server-verified sources (the callback
 * subject and `OidcLoginState.linkMemberSub`), never from client input.
 *
 * A link held by a different member is refused with 409 `identity_taken` (`ON CONFLICT DO NOTHING`
 * would report success). Replaying the same member's link is a no-op. The insert also clears any
 * display-name override in the same transaction, since members with an IdP sign-in may not set one.
 */
function identityTaken(): Error {
  return Object.assign(
    new Error('this sign-in is already linked to a different member of this workspace'),
    { statusCode: 409, code: 'identity_taken' },
  )
}

export async function linkMemberIdentity(
  db: TenantDb,
  tenantId: string,
  connectionId: string,
  externalSubject: string,
  memberSub: string,
  notice: NoticeChoice,
): Promise<void> {
  try {
    await db.tx(async (tx) => {
      const [existing] = await tx<{ member_sub: string }[]>`
        SELECT member_sub FROM member_identities
        WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId} AND external_subject = ${externalSubject}
        LIMIT 1`
      if (existing && existing.member_sub !== memberSub) throw identityTaken()
      if (existing) return
      await tx`
        INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
        VALUES (${tenantId}, ${connectionId}, ${externalSubject}, ${memberSub})`
      await tx`UPDATE members SET display_name_override = NULL, updated_at = now() WHERE tenant_id = ${tenantId} AND sub = ${memberSub}`
      // Notify only on a real insert, in this transaction.
      if (sendsNotice(notice)) {
        await noticeSecurityChange(tx, { tenantId, memberSub, class: IDENTITY_LINKED_CLASS, device: notice.device })
      }
    })
  } catch (e) {
    // Two concurrent links can both pass the SELECT; the loser gets a unique violation. Its transaction
    // is aborted, so re-read outside it and answer as above instead of a 500.
    if ((e as { code?: string }).code !== '23505') throw e
    const [winner] = await db.sql<{ member_sub: string }[]>`
      SELECT member_sub FROM member_identities
      WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId} AND external_subject = ${externalSubject}
      LIMIT 1`
    if (!winner || winner.member_sub !== memberSub) throw identityTaken()
    // Same member: the winner already did both writes.
  }
}

/**
 * Remove a member's own links to a connection. Returns whether one existed. The caller must first
 * re-authenticate the member and confirm another way in (`memberHasAnotherWayIn` with
 * `excludeLinkOnly`, or a usable local credential). Takes a `Sql` so it can share the audit row's
 * transaction.
 *
 * Known gap: connection-derived groups and roles are not revoked here. They lapse at the next sign-in.
 */
export async function unlinkMemberIdentity(
  sql: Sql,
  tenantId: string,
  connectionId: string,
  memberSub: string,
  notice: NoticeChoice,
): Promise<boolean> {
  const [row] = await sql<{ id: string }[]>`
    DELETE FROM member_identities
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId} AND member_sub = ${memberSub}
    RETURNING id`
  if (row && sendsNotice(notice)) {
    await noticeSecurityChange(sql, { tenantId, memberSub, class: IDENTITY_UNLINKED_CLASS, device: notice.device })
  }
  return !!row
}

/**
 * Admin removal of one link by row id. A member can hold several links to one connection, so this must
 * not delete by connection. `memberSub` ensures a `linkId` belonging to another member does nothing.
 */
export async function unlinkMemberIdentityById(
  sql: Sql,
  tenantId: string,
  linkId: string,
  memberSub: string,
  notice: NoticeChoice,
): Promise<{ connectionId: string } | null> {
  const [row] = await sql<{ connection_id: string }[]>`
    DELETE FROM member_identities
    WHERE id = ${linkId} AND tenant_id = ${tenantId} AND member_sub = ${memberSub}
    RETURNING connection_id`
  // The only caller is the admin unlink, so no device is attached.
  if (row && sendsNotice(notice)) {
    await noticeSecurityChange(sql, { tenantId, memberSub, class: IDENTITY_UNLINKED_BY_ADMIN_CLASS })
  }
  return row ? { connectionId: row.connection_id } : null
}

export type AdminUnlinkResult = { ok: true } | { ok: false; reason: 'not_found' | 'last_way_in' | 'reset_self' }

/** The whole admin unlink: last-way-in guard, delete, audit and group revoke. */
export async function adminUnlinkMemberIdentity(
  db: TenantDb,
  fga: OpenFgaClient,
  tenant: { id: string; plan: string },
  adminSub: string,
  targetSub: string,
  linkId: string,
  env?: string | undefined,
): Promise<AdminUnlinkResult> {
  // Self-unlink must go through the self-service route, which requires re-authentication and keeps the
  // caller's own session.
  if (targetSub === adminSub) return { ok: false, reason: 'reset_self' }

  return db.tx(async (tx) => {
    // Existence first, so an unknown linkId is a 404 and never `last_way_in`.
    const [link] = await tx<{ connection_id: string }[]>`
      SELECT connection_id FROM member_identities WHERE id = ${linkId} AND tenant_id = ${tenant.id} AND member_sub = ${targetSub}`
    if (!link) return { ok: false, reason: 'not_found' }

    // Same last-way-in check as self-service, applied to the target. `memberHasAnotherWayIn` excludes
    // local credentials, so those are checked separately. The transaction gives atomicity only: two
    // admins unlinking different links at once can still race, which is accepted.
    const [cred] = await tx<[{ member_sub: string }?]>`
      SELECT member_sub FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${targetSub}`
    const credentialWorks = cred && loginMethodCeiling(env).has('local')
      ? await (async () => {
          if (!(await localLoginEnabled({ sql: tx } as never))) return false
          const stance = await resolveSsoStance({ sql: tx } as never, tenant, env)
          return !stance.biting || (await isSsoExempt({ sql: tx } as never, targetSub))
        })()
      : false
    if (!credentialWorks && !(await memberHasAnotherWayIn({ sql: tx } as never, tenant, targetSub, { excludeLinkId: linkId, env }))) {
      return { ok: false, reason: 'last_way_in' }
    }

    // The row-scoped delete (above). The SELECT already showed this row exists within this tx's view.
    const result = await unlinkMemberIdentityById(tx, tenant.id, linkId, targetSub, { send: true })
    if (!result) return { ok: false, reason: 'not_found' } // narrow, genuinely-concurrent race (READ COMMITTED, no row lock on the SELECT above), so it is handled
    await auditIfEntitled(tx, tenant, {
      // Same action name as self-service. Actor and target tell them apart.
      actor: `user:${adminSub}`, action: 'member.identity_unlinked', target: `member:${targetSub}`,
    })
    // A security act: every session of the target ends with the link.
    await destroyMemberSessions(tenant.id, targetSub, { within: tx })
    // `revokeMemberConnectionSlice` may only run when the connection no longer admits the member. A
    // sibling link to the same connection still does, so skip it then (the deleted link's groups lapse
    // at the next sign-in).
    const [sibling] = await tx<{ id: string }[]>`
      SELECT id FROM member_identities WHERE tenant_id = ${tenant.id} AND connection_id = ${result.connectionId} AND member_sub = ${targetSub} LIMIT 1`
    if (!sibling) {
      const effective = await resolveLoginConnections({ sql: tx } as never, tenant, env)
      const conn = effective.find((c) => c.id === result.connectionId)
      const stillAdmits = conn ? connectionAdmitsSubject(conn, targetSub) : false
      if (!stillAdmits) await revokeMemberConnectionSlice(tx, fga, tenant.id, result.connectionId, targetSub)
    }
    return { ok: true }
  })
}
