// Member sessions. The browser holds an opaque host-only cookie and the session is a row of
// `member_sessions`, found by the SHA-256 of the cookie value, so logout, force-logout and removal take
// effect by deleting the row and stay in effect across any restart. Programmatic clients use
// Bearer tokens instead.
import { createHash, randomBytes } from 'node:crypto'
import type { OpenFgaClient } from '@openfga/sdk'
import { emit } from '@wikistead/events'
import type { Sql } from 'postgres'
import type { TenantDb } from '../db/index.js'
import { pool } from '../db/pool.js'
import { listAllTenantIds } from '../db/registry.js'
import { syncMemberGroups, recordConnectionGroups } from './group-sync.js'
import { coerceGroups } from './oidc.js'
import { enrollEligible } from './enroll-policy.js'
import { getEnrollConfig } from './enroll-domains.js'
import { enrolUnderSeatCap, type SeatTenant } from './invites.js'
import { ensurePersonalSpace } from '../routes/spaces.js'
import { seedGettingStartedPage } from '../onboarding/getting-started.js'
import type { SearchDriver } from '../search/index.js'
import { isKnownLang, type Lang } from '../locale.js'
import { auditIfEntitled } from '../audit/sink.js'
import { noticeAddressChange } from '../email/security-notice.js'
import { isHttpsRequest } from './request-protocol.js'
import type { FastifyRequest } from 'fastify'

export const SESSION_COOKIE = 'wks_sess'

// No `domain`, so the cookie is host-only and never crosses tenants (the server also checks
// session.tenantId). `secure` follows the request's protocol and ignores NODE_ENV: a TLS-off self-host
// runs with NODE_ENV=production, and browsers drop `Secure` cookies set over plain HTTP.
export function sessionCookieOptions(req: Pick<FastifyRequest, 'headers' | 'protocol'>) {
  return {
    httpOnly: true,
    secure: isHttpsRequest(req),
    sameSite: 'lax' as const,
    path: '/',
    // no domain (host-only)
  }
}

// Placeholder TTLs, not yet env-configurable.
const IDLE_TTL_S = 7 * 24 * 3600 // sliding idle window, from last_seen_at
const ABSOLUTE_TTL_S = 30 * 24 * 3600 // hard cap from login, never extended
const IDLE_REFRESH_THROTTLE_S = 3600 // re-slide at most once/hour so requests rarely write

/**
 * How the session was established. Not a yes/no "second factor" flag, because federated logins are
 * outside the second-factor policy and do not fail it. Absent reads as `local` (see `doorOf`).
 */
export type SessionDoor =
  | 'local'         // password sign-in, no second factor
  | 'local+factor'  // password sign-in with a second factor
  | 'federated'     // OIDC or SAML, outside the second-factor policy
  | 'operator'      // break-glass, bypasses requirements
  // The Wikistead account issuer, on a deployment that declares it (PLATFORM_OIDC_SUBJECT_NAMESPACE).
  // Its `amr` is trusted, so the second-factor policy applies to it.
  | 'account'         // account sign-in, no second factor in `amr`
  | 'account+factor'  // account sign-in with `mfa` in `amr`

export interface SessionData {
  tenantId: string
  sub: string
  email: string | null
  role: string
  groups: string[]
  createdAt: number // epoch ms
  absExpiry: number // epoch ms = createdAt + ABSOLUTE_TTL
  /** Absent on older sessions, so read through `doorOf`. */
  door?: SessionDoor
  /** The account issuer's `amr` (RFC 8176), only on the `account` doors. */
  amr?: string[]
  /** Coarse browser + OS ("Chrome · macOS") from `coarseDevice`, never the raw User-Agent. Absent on older sessions. */
  device?: string
  /**
   * Signed in during the grace of an account-deletion request. The request hook holds such a session
   * on the "Keep my account" page until the request is cancelled. Re-checked against the member row on
   * every request.
   */
  deletionPending?: true
}

/**
 * The door of a session. Sessions without the field read as `local`, so an old cookie cannot bypass a
 * second-factor requirement.
 */
export function doorOf(s: Pick<SessionData, 'door'>): SessionDoor {
  return s.door ?? 'local'
}

/** What the database holds instead of the cookie value. */
const hashSid = (sid: string): Buffer => createHash('sha256').update(sid).digest()

interface SessionRow {
  id_hash: Uint8Array
  tenant_id: string
  sub: string
  data: Omit<SessionData, 'tenantId' | 'sub' | 'createdAt' | 'absExpiry'>
  created_at: Date
  last_seen_at: Date
  expires_at: Date
}

const toSession = (r: SessionRow): SessionData => ({
  ...r.data, tenantId: r.tenant_id, sub: r.sub, createdAt: r.created_at.getTime(), absExpiry: r.expires_at.getTime(),
})

const isLive = (r: SessionRow, now: number): boolean =>
  now < r.expires_at.getTime() && now - r.last_seen_at.getTime() < IDLE_TTL_S * 1000

// `member_sessions` is always the table in `public`, whatever the workspace's isolation, so these set the
// row-level-security context themselves instead of going through withTenantTx.
async function tenantTx<T>(tenantId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  return pool.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`
    return fn(tx as unknown as Sql)
  }) as Promise<T>
}

async function insertSession(tx: Sql, idHash: Buffer, s: SessionData): Promise<void> {
  const { tenantId, sub, createdAt, absExpiry, ...data } = s
  await tx`
    INSERT INTO public.member_sessions (id_hash, tenant_id, sub, data, created_at, last_seen_at, expires_at)
    VALUES (${idHash}, ${tenantId}, ${sub}, ${tx.json(data as never)}, ${new Date(createdAt)}, ${new Date()}, ${new Date(absExpiry)})`
}

// The tenant's default language for server-composed strings, 'en' when unset or unknown.
export async function tenantDefaultLang(db: TenantDb): Promise<Lang> {
  return (await tenantMailLang(db)) ?? 'en'
}

// Like above, but null when nobody chose, so mail can fall back to the user's app language.
export async function tenantMailLang(db: TenantDb): Promise<Lang | null> {
  try {
    const [row] = await db.sql<[{ default_lang: string | null }?]>`
      SELECT default_lang FROM tenant_settings LIMIT 1`
    return isKnownLang(row?.default_lang) ? row!.default_lang : null
  } catch {
    return null // best-effort
  }
}

// Initial personal-space name. `Record<Lang, ...>` makes a new language a compile error until its
// phrasing is added.
const PERSONAL_SPACE_PHRASING: Record<Lang, { generic: string; possessive: (name: string) => string }> = {
  en: { generic: 'Personal Space', possessive: (name) => `${name}'s Space` },
  ja: { generic: 'マイスペース', possessive: (name) => `${name}のスペース` },
  // Some languages use a colon/particle form to avoid declining an arbitrary display name.
  de: { generic: 'Persönlicher Bereich', possessive: (name) => `${name}s Bereich` },
  fr: { generic: 'Espace personnel', possessive: (name) => `Espace de ${name}` },
  es: { generic: 'Espacio personal', possessive: (name) => `Espacio de ${name}` },
  it: { generic: 'Spazio personale', possessive: (name) => `Spazio di ${name}` },
  nl: { generic: 'Persoonlijke ruimte', possessive: (name) => `Ruimte van ${name}` },
  'pt-BR': { generic: 'Espaço pessoal', possessive: (name) => `Espaço de ${name}` },
  ru: { generic: 'Личное пространство', possessive: (name) => `Личное пространство: ${name}` },
  uk: { generic: 'Особистий простір', possessive: (name) => `Особистий простір: ${name}` },
  'zh-Hans': { generic: '个人空间', possessive: (name) => `${name}的个人空间` },
  ko: { generic: '개인 스페이스', possessive: (name) => `${name}의 스페이스` },
}

export function personalSpaceName(displayName: string, lang: Lang): string {
  const phrasing = PERSONAL_SPACE_PHRASING[lang]
  if (!displayName) return phrasing.generic
  return phrasing.possessive(displayName)
}

function newSid(): string {
  return randomBytes(32).toString('base64url')
}

export async function createSession(
  m: { tenantId: string; sub: string; email?: string | null; role?: string; groups?: string[]; door?: SessionDoor; amr?: string[]; device?: string | null; deletionPending?: boolean },
): Promise<string> {
  const now = Date.now()
  const data: SessionData = {
    tenantId: m.tenantId,
    sub: m.sub,
    email: m.email ?? null,
    role: m.role ?? 'member',
    groups: m.groups ?? [],
    createdAt: now,
    absExpiry: now + ABSOLUTE_TTL_S * 1000,
    // Omitted on purpose: `doorOf` reads absence as `local`.
    ...(m.door ? { door: m.door } : {}),
    ...(m.amr ? { amr: m.amr } : {}),
    ...(m.device ? { device: m.device } : {}),
    ...(m.deletionPending ? { deletionPending: true as const } : {}),
  }
  const sid = newSid()
  await tenantTx(m.tenantId, (tx) => insertSession(tx, hashSid(sid), data))
  return sid
}

/**
 * Lift the "Keep my account" hold from one session once its request is gone. `sql` is the request's
 * connection, scoped to the session's workspace.
 */
export async function clearSessionDeletionPending(sid: string, sql: Sql): Promise<void> {
  await sql`UPDATE public.member_sessions SET data = data - 'deletionPending' WHERE id_hash = ${hashSid(sid)}`
}

/**
 * The live session behind a cookie value, from whichever workspace: the caller compares `tenantId`.
 *
 * Pass the request's own connection as `sql`. Every request reads its session while holding that
 * connection, so taking a second one from the pool here would deadlock the pool under load.
 */
export async function readSession(sid: string, sql: Sql): Promise<SessionData | null> {
  const idHash = hashSid(sid)
  const [row] = await sql<SessionRow[]>`SELECT * FROM public.member_session_by_hash(${idHash})`
  const now = Date.now()
  // Left for purgeExpiredSessions: an expired row is refused here for as long as it exists.
  if (!row || !isLive(row, now)) return null
  // Slide the idle window at most once per throttle window, so requests rarely write. On another
  // workspace's connection row-level security matches nothing, and that session is about to be refused.
  if (now - row.last_seen_at.getTime() > IDLE_REFRESH_THROTTLE_S * 1000) {
    await sql`UPDATE public.member_sessions SET last_seen_at = ${new Date(now)} WHERE id_hash = ${idHash}`
  }
  return toSession(row)
}

/** Sign out one session (the caller clears the cookie). */
export async function destroySession(sid: string): Promise<void> {
  const idHash = hashSid(sid)
  const [row] = await pool<SessionRow[]>`SELECT * FROM public.member_session_by_hash(${idHash})`
  if (row) await revokeWhere(row.tenant_id, row.sub, (s) => s.idHash.equals(idHash))
}

/** One session of a member. */
interface StoredSession {
  idHash: Buffer
  data: SessionData
  lastActiveAt: number
}

const fromRow = (r: SessionRow): StoredSession =>
  ({ idHash: Buffer.from(r.id_hash), data: toSession(r), lastActiveAt: r.last_seen_at.getTime() })

const rowsOf = (tx: Sql, tenantId: string, sub: string) =>
  tx<SessionRow[]>`SELECT * FROM public.member_sessions WHERE tenant_id = ${tenantId} AND sub = ${sub}`

async function liveSessions(tenantId: string, sub: string): Promise<StoredSession[]> {
  const now = Date.now()
  const rows = await tenantTx(tenantId, (tx) => rowsOf(tx, tenantId, sub))
  return rows.filter((r) => isLive(r, now)).map(fromRow)
}

/**
 * Delete the member's sessions that `doomed` picks. Every revocation goes through here. Returns how many.
 *
 * Pass the transaction of the change that ends the sessions (a new password, a removed factor) as
 * `within`, so that both are saved or neither is. It must be scoped to the same workspace.
 */
async function revokeWhere(
  tenantId: string, sub: string, doomed: (s: StoredSession) => boolean, within?: Sql,
): Promise<number> {
  const revoke = async (tx: Sql): Promise<number> => {
    const hashes = (await rowsOf(tx, tenantId, sub)).map(fromRow).filter(doomed).map((s) => s.idHash)
    if (hashes.length === 0) return 0
    return (await tx`DELETE FROM public.member_sessions WHERE tenant_id = ${tenantId} AND id_hash IN ${tx(hashes)}`).count
  }
  return within ? revoke(within) : tenantTx(tenantId, revoke)
}

// Revoke every session of a member (removal, admin force-logout), effective immediately.
export async function destroyMemberSessions(
  tenantId: string, sub: string,
  // `exceptSid`: the session to keep, normally the one that just changed the password.
  opts: { exceptSid?: string; within?: Sql } = {},
): Promise<void> {
  const keep = opts.exceptSid ? hashSid(opts.exceptSid) : null
  await revokeWhere(tenantId, sub, (s) => !keep || !s.idHash.equals(keep), opts.within)
}

/** "Sign out everywhere else". Returns how many sessions ended. */
export async function destroyOtherOwnSessions(
  tenantId: string, sub: string, currentSid: string, within?: Sql,
): Promise<number> {
  const keep = hashSid(currentSid)
  return revokeWhere(tenantId, sub, (s) => !s.idHash.equals(keep), within)
}

/**
 * End every member session of every workspace. For a restored database, which holds sessions that were
 * signed out or revoked after the backup was taken. Returns how many it ended.
 */
export async function endAllStoredSessions(): Promise<number> {
  let ended = 0
  for (const { id } of await listAllTenantIds(pool)) {
    ended += (await tenantTx(id, (tx) => tx`DELETE FROM public.member_sessions WHERE tenant_id = ${id}`)).count
  }
  return ended
}

/**
 * Delete the workspace's expired sessions, which carry an address and a device name. `sql` is scoped to
 * the workspace. Run by the hourly retention pass. Returns how many it deleted.
 */
export async function purgeExpiredSessions(sql: Sql): Promise<number> {
  const r = await sql`
    DELETE FROM public.member_sessions
     WHERE expires_at <= now() OR last_seen_at <= now() - make_interval(secs => ${IDLE_TTL_S})`
  return r.count
}

const handleOf = (idHash: Buffer): string =>
  createHash('sha256').update('session-handle:').update(idHash).digest('base64url').slice(0, 32)

/**
 * Public handle for a session. The sid is the cookie's bearer secret and must never be listed, so
 * sessions are addressed by a one-way digest of what the database holds.
 */
export function sessionHandle(sid: string): string {
  return handleOf(hashSid(sid))
}

/** One live session of the caller, as the account screen lists it. */
export interface MemberSessionSummary {
  id: string
  current: boolean
  /**
   * The door as recorded. The account doors are not folded into `federated`, which is exempt from the
   * second-factor policy while they are not.
   */
  door: SessionDoor
  /** "Chrome · macOS", or null for older sessions and unrecognised browsers. */
  device: string | null
  createdAt: number
  /** Accurate only to within IDLE_REFRESH_THROTTLE_S. */
  lastActiveAt: number
}

/**
 * A member's live sessions in one tenant, current first, then by recent activity. Listing does not
 * extend any idle window.
 */
export async function listMemberSessions(
  tenantId: string, sub: string, currentSid: string,
): Promise<MemberSessionSummary[]> {
  const current = hashSid(currentSid)
  const out: MemberSessionSummary[] = []
  for (const { idHash, data, lastActiveAt } of await liveSessions(tenantId, sub)) {
    out.push({
      id: handleOf(idHash),
      current: idHash.equals(current),
      door: doorOf(data),
      device: data.device ?? null,
      createdAt: data.createdAt,
      lastActiveAt: Math.max(lastActiveAt, data.createdAt),
    })
  }
  return out.sort((a, b) => Number(b.current) - Number(a.current) || b.lastActiveAt - a.lastActiveAt)
}

/**
 * Revoke one of the caller's own sessions by handle. Only the caller's sessions are searched, so anyone
 * else's handle is `not_found`. The current session is refused (use logout).
 */
export async function destroyMemberSessionByHandle(
  tenantId: string, sub: string, handle: string, currentSid: string,
): Promise<'revoked' | 'not_found' | 'current'> {
  if (handle === sessionHandle(currentSid)) return 'current'
  const revoked = await revokeWhere(tenantId, sub, (s) => handleOf(s.idHash) === handle)
  return revoked > 0 ? 'revoked' : 'not_found'
}

/**
 * Doors a second-factor requirement applies to. An allowlist: `federated` is out of scope, `operator`
 * is the break-glass path, and a new door must be added deliberately.
 */
const SWEEPABLE_DOORS: SessionDoor[] = ['local', 'local+factor', 'account']

/**
 * An `account+factor` session is swept only when its recorded `amr` fails the new stance (e.g. TOTP
 * under `passkey`). Without `stillSatisfied` it is kept.
 */
const sweepable = (data: SessionData, stillSatisfied?: (amr: string[]) => boolean): boolean => {
  const door = doorOf(data)
  if (SWEEPABLE_DOORS.includes(door)) return true
  return door === 'account+factor' && !!stillSatisfied && !stillSatisfied(data.amr ?? [])
}

// The count and the sweep must agree, because admins see the count before they narrow the policy.
const swept = (stillSatisfied?: (amr: string[]) => boolean) => (s: StoredSession): boolean =>
  sweepable(s.data, stillSatisfied)

export async function destroyUnsatisfiedSessions(
  tenantId: string, subs: string[], stillSatisfied?: (amr: string[]) => boolean, within?: Sql,
): Promise<number> {
  let revoked = 0
  for (const sub of subs) revoked += await revokeWhere(tenantId, sub, swept(stillSatisfied), within)
  return revoked
}

/**
 * How many of these members hold a session the sweep would take.
 */
export async function countSweptSessions(
  tenantId: string, subs: string[], stillSatisfied?: (amr: string[]) => boolean,
): Promise<number> {
  let n = 0
  for (const sub of subs) {
    if ((await liveSessions(tenantId, sub)).some(swept(stillSatisfied))) n++
  }
  return n
}

/**
 * Revoke every member session in the tenant, including federated ones. Used after a custom domain
 * becomes the canonical host, since session cookies are bound to the old host.
 */
export async function destroyAllTenantSessions(tenantId: string, subs: string[]): Promise<void> {
  for (const sub of subs) await destroyMemberSessions(tenantId, sub)
}

// Turn verified identity claims into a session. The IdP proves identity, while entry to the tenant is
// checked here (FGA tenant#member), and a non-member gets 403 unless the enrol policy admits them.
export async function establishMemberSession(
  deps: { db: TenantDb; fga: OpenFgaClient; searchDriver?: SearchDriver },
  tenant: SeatTenant,
  claims: { sub: string; email?: string | null; emailVerified?: boolean | null; name?: string | null; picture?: string | null; groups?: string[] },
  // True only when the caller validated the raw external sub and minted the namespaced form
  // (wc<conn8>_<raw>) itself. Never set from request data.
  opts?: {
    subMintedInternally?: boolean
    // Local password sign-in: never auto-enrols (membership was decided at invite time) and never
    // writes the profile from claims (a local member edits their own).
    localIdentity?: boolean
    // Absent reads as `local`, the conservative value. All product callers pass it.
    door?: SessionDoor
    // The account issuer's `amr`, recorded with an `account` door (the sweep reads it).
    amr?: string[]
    // Connection id as used by `member_identities` (tenant_oidc or tenant_saml id, or 'platform').
    // Absent for local logins and legacy OAuth state, where `claims.groups` is written directly.
    connectionId?: string
    // Coarse browser + OS from `coarseDevice`, shown in the member's session list.
    device?: string | null
  },
): Promise<string> {
  // Externally asserted subjects must not use the reserved internal prefixes or exceed the
  // FGA-safe length. Refused like any non-member, so it is not an oracle.
  if (!opts?.subMintedInternally && !opts?.localIdentity) {
    const { assertExternalSub } = await import('./reserved-subs.js')
    assertExternalSub(claims.sub, () => Object.assign(new Error('not a member of this tenant'), { statusCode: 403 }))
  }
  // Membership is a raw relation on the tenant object, so call FGA directly.
  const { allowed } = await deps.fga.check({ user: `user:${claims.sub}`, relation: 'member', object: `tenant:${tenant.id}` })
  if (!allowed) {
    // Auto-enrol if the tenant's enrol policy admits this login (see enrollEligible). The seat cap
    // is enforced by enrolUnderSeatCap, shared with invite accept. A local sign-in never enrols.
    if (opts?.localIdentity) throw Object.assign(new Error('not a member of this tenant'), { statusCode: 403 })
    const cfg = await getEnrollConfig(deps.db)
    const eligible = enrollEligible({
      policy: cfg.policy,
      email: claims.email,
      // The domain policy requires the IdP to assert exactly true. Otherwise an invite is needed.
      emailVerified: claims.emailVerified ?? null,
      groups: coerceGroups(claims.groups, claims.sub), // re-normalise (idempotent)
      verifiedDomains: cfg.verifiedDomains,
      allowedGroups: cfg.allowedGroups,
    })
    // The only refusal with a code, so the user is told "not a member". DB or FGA failures carry no
    // code, so an outage is never reported that way.
    if (!eligible) throw Object.assign(new Error('not a member of this tenant'), { statusCode: 403, code: 'not_member' })
    // Seat lock, cap, member insert and FGA write in one tx. Throws 402 on the cap, or 409
    // address_taken when the address already belongs to a member (routes/auth.ts explains that).
    await deps.db.tx((tx) => enrolUnderSeatCap(tx, deps.fga, tenant, claims, 'member', 'auto'))
  }

  // Members frozen by a plan downgrade keep their data and membership tuple but cannot sign in.
  // Checked after membership, so non-members still get the plain 403.
  const [frozen] = await deps.db.sql<{ deactivated_at: Date | null; deletion_requested_at: Date | null }[]>`
    SELECT deactivated_at, deletion_requested_at FROM members WHERE tenant_id = ${tenant.id} AND sub = ${claims.sub}
  `
  if (frozen?.deactivated_at) {
    throw Object.assign(new Error('account deactivated by a plan change'), { statusCode: 403, code: 'member_deactivated' })
  }

  // Upsert profile and groups and mirror them into FGA `group#member` in one tx, so a failed sync
  // rolls back and the next login re-derives the diff. A local login only reads the row, otherwise
  // it would blank the member's own display name.
  const localRow = opts?.localIdentity
    ? (await deps.db.sql<{ role: string; groups: string[] }[]>`
        SELECT role, groups FROM members WHERE tenant_id = ${tenant.id} AND sub = ${claims.sub}`)[0]
    : undefined
  // FGA says member but there is no row (partial removal, manual tuple): answer as a non-member.
  if (opts?.localIdentity && !localRow) {
    throw Object.assign(new Error('not a member of this tenant'), { statusCode: 403 })
  }
  const row = opts?.localIdentity
    ? localRow!
    : await deps.db.tx(async (tx) => {
    // Lock the row before the upsert overwrites the address, so concurrent sign-ins serialize and
    // the old address is notified once.
    const [prevRow] = await tx<[{ groups: string[]; email: string | null }?]>`
      SELECT groups, email FROM members WHERE tenant_id = ${tenant.id} AND sub = ${claims.sub} FOR UPDATE`
    // Insert first: `member_connection_groups` has an FK to this row. `groups` is left out of the
    // update because the union below is authoritative for existing members.
    let [r] = await tx<[{ role: string; groups: string[] }]>`
      INSERT INTO members (tenant_id, sub, email, display_name, picture_url, groups)
      VALUES (${tenant.id}, ${claims.sub}, ${claims.email ?? null}, ${claims.name ?? null}, ${claims.picture ?? null}, ${deps.db.sql.array(claims.groups ?? [])})
      ON CONFLICT (tenant_id, sub) DO UPDATE SET
        -- An address change clears the "could not be delivered" mark — it was about the OLD address.
        mail_undeliverable_at = CASE WHEN members.email IS DISTINCT FROM EXCLUDED.email THEN NULL ELSE members.mail_undeliverable_at END,
        email = EXCLUDED.email, display_name = EXCLUDED.display_name, picture_url = EXCLUDED.picture_url, updated_at = now()
      RETURNING role, groups
    `
    // Notify the old address of an IdP-side change, in this tx so a rollback announces nothing.
    if (prevRow) {
      await noticeAddressChange(tx, { tenantId: tenant.id, memberSub: claims.sub, previous: prevRow.email, next: claims.email ?? null })
    }
    // `members.groups` is the union over all connections the member has signed in through, so one
    // connection's login does not erase another's grants.
    const groups = opts?.connectionId
      ? await recordConnectionGroups(tx, tenant.id, opts.connectionId, claims.sub, claims.groups ?? [])
      : (claims.groups ?? [])
    ;[r] = await tx<[{ role: string; groups: string[] }]>`
      UPDATE members SET groups = ${deps.db.sql.array(groups)}, updated_at = now()
      WHERE tenant_id = ${tenant.id} AND sub = ${claims.sub}
      RETURNING role, groups
    `
    await syncMemberGroups(deps.fga, tenant.id, claims.sub, prevRow?.groups ?? [], r.groups)
    return r
  })
  // One-time personal space for the workspace creator (only while `personal_space_pending` is set).
  // Best-effort so it never blocks login. Only its initial name uses the tenant's default language.
  try {
    const displayName = claims.name?.trim() || claims.email?.split('@')[0] || ''
    const lang = await tenantDefaultLang(deps.db)
    const name = personalSpaceName(displayName, lang)
    const created = await ensurePersonalSpace(deps.db, deps.fga, { tenantId: tenant.id, userId: claims.sub, name, plan: tenant.plan, role: row.role })
    // Seed the Getting started page only when this sign-in created the admin's personal space. The
    // seeder skips workspaces that already have pages.
    if (created && deps.searchDriver && row.role === 'admin') {
      try {
        await seedGettingStartedPage(deps.db, deps.fga, deps.searchDriver, { tenantId: tenant.id, spaceId: created.id, userId: claims.sub, lang })
      } catch { /* a missing welcome page is not worth a failed sign-in */ }
    }
  } catch { /* never block login */ }
  // Login applies no tenant default role and never grants tenant admin from an IdP group, since
  // whoever edits the group at the IdP would then control the tenant.
  const role = row.role
  const door = opts?.door ?? 'local'
  // Record the sign-in only after the session exists, so a failure to create it is not logged as one.
  const sid = await createSession({
    tenantId: tenant.id,
    sub: claims.sub,
    email: claims.email ?? null,
    role,
    groups: row.groups,
    ...(opts?.door ? { door: opts.door } : {}),
    ...(opts?.amr ? { amr: opts.amr } : {}),
    ...(opts?.device ? { device: opts.device } : {}),
    // Signing in does not cancel a pending deletion. The user chooses on the "Keep my account" page.
    ...(frozen?.deletion_requested_at ? { deletionPending: true } : {}),
  })
  // Best-effort: a ledger or bus failure must not fail login. The audit tx is separate from the
  // group sync and awaited, so a ledger outage adds latency. The webhook emit is fire-and-forget.
  await deps.db.tx((tx) => auditIfEntitled(tx, tenant, {
    actor: `user:${claims.sub}`, action: 'member.signed_in', target: `member:${claims.sub}`,
  })).catch((err: unknown) => console.error('[member.signed_in] audit write failed', err))
  emit({ type: 'member.signed_in', tenantId: tenant.id, actorId: claims.sub, targetSub: claims.sub, door })
  return sid
}
