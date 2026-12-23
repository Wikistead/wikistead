import { samlEntitled } from './saml-entitlement.js'
import type { TenantDb } from '../db/index.js'
import { loadPlatformOidc, platformOidcLabel, platformOidcTrustsEmail, type TenantOidcConfig } from './oidc.js'
import { RESERVED_SUB_RE, ACCOUNT_SUB_PREFIX } from './reserved-subs.js'
import { platformMayAssertAccountSub } from './platform-subject-namespace.js'

// Resolves which login methods a tenant offers. The deployment's `LOGIN_METHODS` is a ceiling, the
// tenant's configuration selects within it, and the intersection is computed at read time. Every login
// entry point (start, callback, signup, SAML start/ACS) checks it and answers an excluded method with
// the same 404 as an unknown tenant. `viaTenantOidc` must be preserved: first-admin bootstrap uses it.

// Password sign-in is listed like any other method so the lockout guard can see it.
export type LoginMethod = 'tenant-oidc' | 'platform-oidc' | 'saml' | 'local'
const ALL_METHODS: readonly LoginMethod[] = ['tenant-oidc', 'platform-oidc', 'saml', 'local']

// Unset means every method. Unknown tokens are ignored, and a value naming none fails at boot
// (assertLoginCeilingValid) instead of serving 404 on every login.
export function loginMethodCeiling(env: string | undefined = process.env.LOGIN_METHODS): Set<LoginMethod> {
  if (env === undefined || env.trim() === '') return new Set(ALL_METHODS)
  const tokens = env.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  const valid = tokens.filter((t): t is LoginMethod => (ALL_METHODS as readonly string[]).includes(t))
  return new Set(valid)
}

export function assertLoginCeilingValid(env: string | undefined = process.env.LOGIN_METHODS): void {
  if (loginMethodCeiling(env).size === 0) {
    throw new Error(
      `LOGIN_METHODS="${env}" resolves to NO login method — every login would 404 and no admin could ever fix it from inside. ` +
      `Valid tokens: ${ALL_METHODS.join(', ')} (unset = all).`,
    )
  }
}

// Any enabled row counts. Looking only at the first row could lapse SSO enforcement while a second
// connection is still live.
async function tenantOidcEnabled(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ enabled: boolean }[]>`SELECT enabled FROM tenant_oidc WHERE enabled LIMIT 1`
  return !!row?.enabled
}

// Password sign-in has no configuration row, so its setting lives in tenant_login_prefs. Absent row
// means off. Only a missing table or column (server ahead of its migration) is tolerated. Other errors
// throw so a failed read is not mistaken for the tenant's choice.
export async function localLoginEnabled(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ local_login_enabled: boolean }[]>`SELECT local_login_enabled FROM tenant_login_prefs LIMIT 1`.catch((err: unknown) => {
    if ((err as { code?: string }).code === '42P01' || (err as { code?: string }).code === '42703') return [] as { local_login_enabled: boolean }[]
    throw err
  })
  return !!row?.local_login_enabled
}

async function platformLoginDisabled(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ platform_login_disabled: boolean }[]>`SELECT platform_login_disabled FROM tenant_login_prefs LIMIT 1`.catch((err: unknown) => {
    if ((err as { code?: string }).code === '42P01') return [] as { platform_login_disabled: boolean }[] // undefined_table
    throw err
  })
  return !!row?.platform_login_disabled
}

async function tenantSamlEnabled(db: TenantDb): Promise<boolean> {
  // The table exists in every deployment, and reading the flag needs no optional module (the entitlement
  // gate still applies). Only a missing table is tolerated.
  const [row] = await db.sql<{ enabled: boolean }[]>`SELECT enabled FROM tenant_saml LIMIT 1`.catch((err: unknown) => {
    if ((err as { code?: string }).code === '42P01') return [] as { enabled: boolean }[] // undefined_table
    throw err
  })
  return !!row?.enabled
}

export interface AvailableLogin {
  methods: Set<LoginMethod>
  // The OIDC choice for /auth/login (tenant IdP wins over platform). Null when neither is effective.
  oidc: { cfg: TenantOidcConfig; viaTenantOidc: boolean } | null
}

// `loadTenantOidcCfg` is injected so that secret decryption stays with the caller.
export async function resolveAvailableLogin(
  db: TenantDb,
  tenant: { plan: string },
  loadTenantOidcCfg: (db: TenantDb) => Promise<TenantOidcConfig | null>,
  env?: string | undefined,
): Promise<AvailableLogin> {
  const ceiling = loginMethodCeiling(env)
  const methods = new Set<LoginMethod>()

  let tenantCfg: TenantOidcConfig | null = null
  if (ceiling.has('tenant-oidc') && (await tenantOidcEnabled(db))) {
    tenantCfg = await loadTenantOidcCfg(db)
    if (tenantCfg) methods.add('tenant-oidc')
  }
  // SAML is decided before platform because it counts as an own IdP below. With no predicate
  // registered the entitlement is false, whatever rows were imported.
  if (ceiling.has('saml') && samlEntitled(tenant) && (await tenantSamlEnabled(db))) {
    methods.add('saml')
  }
  // Local needs no external IdP and has no entitlement gate. It also counts toward ownIdpEffective.
  if (ceiling.has('local') && (await localLoginEnabled(db))) methods.add('local')
  // A tenant may disable the platform IdP to enforce SSO, but only while its own IdP is effective.
  // If that stops (plan downgrade, IdP row removed), platform login reopens instead of locking the
  // tenant out. The stored preference is kept.
  const ownIdpEffective = methods.size > 0
  let platform = ceiling.has('platform-oidc') ? loadPlatformOidc() : null
  if (platform && ownIdpEffective && (await platformLoginDisabled(db))) platform = null
  // A biting SSO stance (sso-stance.ts) leaves only the federated methods and overrides the platform
  // preference. Nothing stored changes.
  const { resolveSsoStance } = await import('./sso-stance.js')
  if ((await resolveSsoStance(db, tenant, env)).biting) {
    methods.delete('local')
    platform = null
  }
  if (platform) methods.add('platform-oidc')

  const oidc = tenantCfg
    ? { cfg: tenantCfg, viaTenantOidc: true }
    : platform
      ? { cfg: platform, viaTenantOidc: false }
      : null
  return { methods, oidc }
}

// The ordered effective connections, computed at read time. The platform connection has no row and
// uses the fixed id 'platform'.
//
// Unlike resolveAvailableLogin, this lists a connection whose secret fails to decrypt, so a caller
// must not render a button the start route cannot honor.
export interface LoginConnection {
  id: string
  kind: 'oidc' | 'saml' | 'platform' | 'local'
  label: string | null
  brand: string | null
  // Whether this connection's groups claim is persisted. Server-internal: login-options does not
  // publish it. The platform IdP is the operator's own and is trusted.
  trustGroups: boolean
  // Whether an asserted email counts as verified without `email_verified: true` (the per-connection
  // opt-in, or PLATFORM_OIDC_TRUST_EMAIL). Server-internal. False for local.
  trustEmail: boolean
  // Set on connections that mint namespaced member subs (wc<conn8>_<externalSub>). Null on the
  // legacy connection, platform and SAML.
  subjectPrefix: string | null
}

export async function resolveLoginConnections(
  db: TenantDb,
  tenant: { plan: string },
  env?: string | undefined,
): Promise<LoginConnection[]> {
  const ceiling = loginMethodCeiling(env)
  const out: LoginConnection[] = []
  if (ceiling.has('tenant-oidc')) {
    const rows = await db.sql<{ id: string; trust_groups: boolean; trust_email: boolean; subject_prefix: string | null; label: string | null; preset: string | null }[]>`
      SELECT id, trust_groups, trust_email, subject_prefix, label, preset FROM tenant_oidc WHERE enabled ORDER BY sort, id`
    // Preset connections show their fixed brand, so their label is not published.
    for (const r of rows) out.push({ id: r.id, kind: 'oidc', label: r.preset ? null : r.label, brand: r.preset, trustGroups: r.trust_groups, trustEmail: r.trust_email, subjectPrefix: r.subject_prefix })
  }
  if (ceiling.has('saml') && samlEntitled(tenant)) {
    // One per tenant. SAML never bootstraps an admin.
    const [row] = await db.sql<{ id: string; trust_groups: boolean; trust_email: boolean }[]>`SELECT id, trust_groups, trust_email FROM tenant_saml WHERE enabled LIMIT 1`.catch((err: unknown) => {
      if ((err as { code?: string }).code === '42P01') return [] as { id: string; trust_groups: boolean; trust_email: boolean }[]
      throw err
    })
    if (row) out.push({ id: row.id, kind: 'saml', label: null, brand: null, trustGroups: row.trust_groups, trustEmail: row.trust_email, subjectPrefix: null })
  }
  // Local has no configuration row, so it uses a fixed id. It never bootstraps an admin and asserts
  // no groups.
  if (ceiling.has('local') && (await localLoginEnabled(db))) {
    out.push({ id: 'local', kind: 'local', label: null, brand: null, trustGroups: false, trustEmail: false, subjectPrefix: null })
  }
  const ownIdpEffective = out.length > 0
  let platform = ceiling.has('platform-oidc') ? loadPlatformOidc() : null
  if (platform && ownIdpEffective && (await platformLoginDisabled(db))) platform = null
  // Same SSO stance filter as resolveAvailableLogin.
  const { resolveSsoStance } = await import('./sso-stance.js')
  if ((await resolveSsoStance(db, tenant, env)).biting) {
    const keep = out.filter((c) => c.kind === 'oidc' || c.kind === 'saml')
    out.length = 0
    out.push(...keep)
    platform = null
  }
  // PLATFORM_OIDC_LABEL is cosmetic (button wording) and never affects access.
  if (platform) out.push({ id: 'platform', kind: 'platform', label: platformOidcLabel(), brand: null, trustGroups: true, trustEmail: platformOidcTrustsEmail(), subjectPrefix: null })
  return out
}

// Which connection ids are effective for the tenant, for the optional member-identity routes. This
// does not claim that a given member can still sign in through one, which depends on the upstream IdP.
export async function effectiveConnectionIds(
  db: TenantDb,
  tenant: { plan: string },
  env?: string | undefined,
): Promise<Set<string>> {
  return new Set((await resolveLoginConnections(db, tenant, env)).map((c) => c.id))
}

/**
 * The ways somebody can actually sign in after a write. A selected method may still not work.
 *
 *   `local`      counted only when an active tenant administrator holds a password.
 *   federated    `unknown`: the product cannot tell whom an external IdP will admit, but counting
 *   platform     it is necessary for SSO-only tenants.
 *
 * The platform fallback is part of the same list, so "nothing left" is checked after key-less `local`
 * entries are dropped. An administrator who holds `admin` only through a group is not counted, which
 * can only over-refuse.
 */
export type WayIn = { id: string; kind: string; usable: 'yes' | 'unknown' }

/**
 * The kinds of write that can close a way in. Some close a connection, and others remove the password an
 * administrator signs in with. `demoting` is separate from `deactivating` only because the refusal
 * wording differs.
 */
export type Closing =
  | { id: string; live: boolean }   // a connection row
  | { credentialOf: string }        // this member's password entrance is going away
  | { deactivating: string }        // this member is being suspended or removed
  | { demoting: string }            // this member stops being an administrator

export async function waysInAfter(
  db: TenantDb,
  tenant: { id: string; plan: string },
  closing: Closing,
  env?: string | undefined,
): Promise<WayIn[]> {
  // The key-taking shapes leave every connection open. Only `local` changes: whether an
  // administrator still holds a key without this person.
  if (!('id' in closing)) {
    const excluded = 'credentialOf' in closing ? closing.credentialOf : 'deactivating' in closing ? closing.deactivating : closing.demoting
    const effective = await resolveLoginConnections(db, tenant, env)
    const out: WayIn[] = []
    for (const c of effective) {
      if (c.kind !== 'local') { out.push({ id: c.id, kind: c.kind, usable: 'unknown' }); continue }
      if (await anAdminHoldsAKey(db, { without: excluded })) {
        out.push({ id: c.id, kind: c.kind, usable: 'yes' })
      }
    }
    // A biting stance removes `local` from the list above, but an exempt administrator with a
    // password can still get in. All three conditions are needed: a lowered ceiling does not
    // rewrite the stored preference.
    const { resolveSsoStance } = await import('./sso-stance.js')
    if ((await resolveSsoStance(db, tenant, env)).biting
      && loginMethodCeiling(env).has('local')
      && (await localLoginEnabled(db))
      && (await anAdminHoldsAKey(db, { exemptOnly: true, without: excluded }))) {
      out.push({ id: 'sso-exemption', kind: 'local', usable: 'yes' })
    }
    return out
  }
  const effective = await resolveLoginConnections(db, tenant, env)
  // `live: false` means the connection being closed is already closed, so nothing is taken away.
  if (!closing.live) return effective.map((c) => ({ id: c.id, kind: c.kind, usable: c.kind === 'local' ? 'yes' : 'unknown' }))

  const { resolveSsoStance } = await import('./sso-stance.js')
  const stanceAfter = await resolveSsoStance(db, tenant, env, { exceptConnectionId: closing.id })
  let remaining = effective.filter((c) => c.id !== closing.id)
  if (!stanceAfter.biting && loginMethodCeiling(env).has('local') && (await localLoginEnabled(db)) && !remaining.some((c) => c.kind === 'local')) {
    remaining = [...remaining, { id: 'local', kind: 'local', label: null, brand: null, trustGroups: false, trustEmail: false, subjectPrefix: null }]
  }
  // Add the platform fallback if it would open. The connection kind is `platform`, and `platform-oidc`
  // is the method name used by the ceiling.
  if (!remaining.some((c) => c.kind === 'platform') && loginMethodCeiling(env).has('platform-oidc') && loadPlatformOidc()) {
    remaining = [...remaining, { id: 'platform', kind: 'platform', label: null, brand: null, trustGroups: false, trustEmail: false, subjectPrefix: null }]
  }

  const out: WayIn[] = []
  for (const c of remaining) {
    if (c.kind !== 'local') { out.push({ id: c.id, kind: c.kind, usable: 'unknown' }); continue }
    if (await anAdminHoldsAKey(db)) out.push({ id: c.id, kind: c.kind, usable: 'yes' })
  }
  return out
}

/**
 * The refusal messages for the SSO-exemption requirement, shared by every write that can break it.
 * Each names an administrator, because `anAdminHoldsAKey` only counts exempt admins: exempting an
 * ordinary member would leave nobody able to fix the workspace during an IdP outage.
 */
export const SSO_FLOOR_REFUSAL = {
  /** Turning the requirement on, and deleting the last exempt admin's credential. */
  needAnExemptAdmin:
    'name at least one exempt administrator who holds a password (and keep password sign-in selected) before requiring SSO — they are the way back in, and the one who can fix things, when the IdP is down.',
  /** Deselecting password sign-in while the requirement is on. */
  passwordsAreWhatMakesItSafe:
    'SSO is required for this workspace, and an exempt administrator holding a password is what makes that safe. Turn the SSO requirement off before deselecting passwords.',
  /** Revoking the last exemption that satisfies the requirement. */
  lastExemptAdmin:
    'this is the last exempt administrator holding a password — exempt another administrator who has one, or turn the SSO requirement off. ' +
    'If nobody else can sign in, an operator can create a new administrator at a fresh address and give each stranded member a password entrance.',
} as const

export async function anAdminHoldsAKey(
  db: TenantDb,
  opts: { without?: string; exemptOnly?: boolean } = {},
): Promise<boolean> {
  // `without` asks whether an administrator would still hold a key once this person no longer does.
  // `exemptOnly` narrows the question to SSO-exempt admins. Both stay in one predicate so the two
  // cannot drift. A passkey-only administrator is not counted (over-refusal is the safe side).
  const excluded = opts.without ?? null
  const [row] = await db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM members m
      JOIN local_credentials c ON c.member_sub = m.sub
      ${opts.exemptOnly ? db.sql`JOIN sso_exemptions se ON se.member_sub = m.sub` : db.sql``}
     WHERE m.role = 'admin' AND m.deactivated_at IS NULL
       AND (${excluded}::text IS NULL OR m.sub <> ${excluded})`
  return (row?.n ?? 0) > 0
}

/**
 * Asks for confirmation before a write removes the last SSO-exempt admin who holds a password. Call
 * it before `assertClosingIsSafe` on every key-taking write. It does nothing if the target is not
 * exempt or no exempt admin holds a key already.
 *
 * It checks `.selected` because `biting` can turn off and on again without any write (a
 * connection's secret failing to decrypt), leaving a window without protection.
 *
 * Returns true when `confirm` overrode a refusal, so the caller can write an audit entry.
 */
export async function assertNotLastExemptAdmin(
  db: TenantDb,
  tenant: { plan: string },
  sub: string,
  confirm: boolean,
): Promise<boolean> {
  const { resolveSsoStance, isSsoExempt } = await import('./sso-stance.js')
  const stance = await resolveSsoStance(db, tenant)
  if (!stance.selected) return false
  if (!(await isSsoExempt(db, sub))) return false // the target is not exempt
  if (await anAdminHoldsAKey(db, { exemptOnly: true, without: sub })) return false // another exempt admin still holds a key
  if (!(await anAdminHoldsAKey(db, { exemptOnly: true }))) return false // already unmet, nothing to protect
  if (confirm) return true // confirmed (SCIM auto-confirms and the caller logs it)
  // `floor` distinguishes this from the `confirm_required` of `assertClosingIsSafe`, which can
  // fire on the same write.
  throw Object.assign(new Error(SSO_FLOOR_REFUSAL.lastExemptAdmin), { statusCode: 409, code: 'confirm_required', floor: 'sso_exempt' })
}

/**
 * Guards a write that may close a way in.
 *
 *   two or more ways in, or one that is `yes`   allowed
 *   none                                        409 `login_lockout`, regardless of `confirm`
 *   exactly one, and it is `unknown`            409 `confirm_required` until repeated with `confirm`
 *
 * Confirmation is only asked at one remaining way in, so SSO-only tenants are not prompted on
 * routine connection changes. Returns true when `confirm` overrode that refusal, so the caller can
 * write an audit entry.
 */
export async function assertClosingIsSafe(
  db: TenantDb,
  tenant: { id: string; plan: string },
  closing: Closing,
  opts: { confirm?: boolean; env?: string | undefined } = {},
): Promise<boolean> {
  const remaining = await waysInAfter(db, tenant, closing, opts.env)
  // Refuse only on a transition: a write that leaves an already empty set empty takes nothing
  // away, and refusing it would have no remedy. Connection writes handle this via `closing.live`.
  // Key-taking shapes need the check here, or an unconfigured tenant could never change roles.
  if (remaining.length === 0 && !('id' in closing)) {
    const before = await waysInAfter(db, tenant, { id: '', live: false }, opts.env)
    if (before.length === 0) return false
  }
  if (remaining.length === 0) {
    throw Object.assign(
      new Error('this is the last effective way to sign in. Enable another connection first, or have an operator run `pnpm tenant:login-methods`.'),
      { statusCode: 409, code: 'login_lockout' },
    )
  }
  if (remaining.length > 1 || remaining[0]!.usable === 'yes') return false
  if (opts.confirm) return true
  throw Object.assign(
    new Error('this would leave one way in, and it cannot be verified from here. Confirm to continue.'),
    { statusCode: 409, code: 'confirm_required', remainingKind: remaining[0]!.kind },
  )
}

export async function assertNotLastWayIn(
  db: TenantDb,
  tenant: { id: string; plan: string },
  exceptId: string,
  env?: string | undefined,
): Promise<void> {
  const effective = await resolveLoginConnections(db, tenant, env)
  if (!effective.some((c) => c.id === exceptId)) return // not effective now
  // Evaluate the state after the write. Removing the last SSO connection can lapse the stance and
  // reopen password sign-in, so re-derive the stance without this row.
  const { resolveSsoStance } = await import('./sso-stance.js')
  const stanceAfter = await resolveSsoStance(db, tenant, env, { exceptConnectionId: exceptId })
  let remaining = effective.filter((c) => c.id !== exceptId)
  if (!stanceAfter.biting) {
    // The stance no longer applies, so count the local method it was hiding.
    if (loginMethodCeiling(env).has('local') && (await localLoginEnabled(db)) && !remaining.some((c) => c.kind === 'local')) {
      remaining = [...remaining, { id: 'local', kind: 'local', label: null, brand: null, trustGroups: false, trustEmail: false, subjectPrefix: null }]
    }
  }
  if (remaining.length > 0) return
  if (loginMethodCeiling(env).has('platform-oidc') && loadPlatformOidc()) return // the platform fallback
  throw Object.assign(
    new Error('this is the last effective way to sign in. Enable another connection first, or have an operator run `pnpm tenant:login-methods`.'),
    { statusCode: 409, code: 'login_lockout' },
  )
}

// Whether one member (not the workspace) has a way in besides their password. `identity_source`
// is unreliable as a proxy: a `local` member may have linked a provider, and a member
// whose connection was deleted may have nothing. Checks:
//
//   a link            member_identities, any connection
//   a minted subject  the sub's prefix names an effective connection, or an unprefixed sub meets an
//                     effective legacy OIDC or platform connection
//
// A `wlocal_` sub matches neither. `excludeConnectionId` asks the same question as if that connection
// and its links were already deleted.
//
// connectionAdmitsSubject answers for one connection. An effective connection may still not admit a
// given member, so callers asking about one connection must use it.
export function connectionAdmitsSubject(conn: LoginConnection, sub: string, env: Record<string, string | undefined> = process.env): boolean {
  const prefix = RESERVED_SUB_RE.exec(sub)?.[0] ?? null
  // An account subject is admitted only by the platform connection of a deployment that declares
  // the namespace, as in the callback.
  if (prefix === ACCOUNT_SUB_PREFIX) return conn.kind === 'platform' && platformMayAssertAccountSub(sub, env)
  return prefix ? conn.subjectPrefix === prefix : conn.subjectPrefix === null && (conn.kind === 'oidc' || conn.kind === 'platform')
}

// Split out so one resolved `effective` list can serve many subs.
function subjectHasMintDerivedEntrance(sub: string, effective: readonly LoginConnection[]): boolean {
  return effective.some((c) => connectionAdmitsSubject(c, sub))
}

// The exclusion options are mutually exclusive, and `?: never` makes passing two a type error.
type MemberHasAnotherWayInOpts =
  | { env?: string | undefined; excludeConnectionId: string; excludeLinkOnly?: never; excludeLinkId?: never }
  | { env?: string | undefined; excludeLinkOnly: string; excludeConnectionId?: never; excludeLinkId?: never }
  // Excludes exactly one link row (the admin unlink route). Sibling links to the same
  // connection still count.
  | { env?: string | undefined; excludeLinkId: string; excludeConnectionId?: never; excludeLinkOnly?: never }
  | { env?: string | undefined; excludeConnectionId?: never; excludeLinkOnly?: never; excludeLinkId?: never }

export async function memberHasAnotherWayIn(
  db: TenantDb,
  tenant: { id: string; plan: string },
  sub: string,
  // `excludeConnectionId`: the connection is going away, so it drops out of both checks.
  // `excludeLinkOnly`: only the stored link is removed, so the connection can still admit the member.
  opts: MemberHasAnotherWayInOpts = {},
): Promise<boolean> {
  const excludeConnection = opts.excludeConnectionId ?? opts.excludeLinkOnly
  const [link] = await db.sql<{ id: string }[]>`
    SELECT id FROM member_identities WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}
      ${excludeConnection ? db.sql`AND connection_id <> ${excludeConnection}` : opts.excludeLinkId ? db.sql`AND id <> ${opts.excludeLinkId}` : db.sql``}
    LIMIT 1`
  if (link) return true

  const effective = (await resolveLoginConnections(db, tenant, opts.env))
    .filter((c) => c.id !== opts.excludeConnectionId)
  return subjectHasMintDerivedEntrance(sub, effective)
}

// Batched form for the members list: one link query and one connection resolution for all subs.
export async function subsWithAnotherWayIn(
  db: TenantDb,
  tenant: { id: string; plan: string },
  subs: readonly string[],
  opts: { env?: string | undefined } = {},
): Promise<Set<string>> {
  if (subs.length === 0) return new Set()
  const linked = await db.sql<{ member_sub: string }[]>`
    SELECT DISTINCT member_sub FROM member_identities WHERE tenant_id = ${tenant.id} AND member_sub = ANY(${subs})`
  const out = new Set(linked.map((r) => r.member_sub))
  const remaining = subs.filter((s) => !out.has(s))
  if (remaining.length > 0) {
    const effective = await resolveLoginConnections(db, tenant, opts.env)
    for (const sub of remaining) if (subjectHasMintDerivedEntrance(sub, effective)) out.add(sub)
  }
  return out
}

// The members a connection's deletion could affect: those linked through it or whose sub carries its
// prefix.
export async function membersReachableThroughConnection(
  db: TenantDb,
  tenant: { id: string; plan: string },
  connectionId: string,
): Promise<string[]> {
  const [conn] = await db.sql<{ subject_prefix: string | null }[]>`
    SELECT subject_prefix FROM tenant_oidc WHERE id = ${connectionId}`
  const linked = await db.sql<{ member_sub: string }[]>`
    SELECT DISTINCT member_sub FROM member_identities WHERE tenant_id = ${tenant.id} AND connection_id = ${connectionId}`
  const minted = conn?.subject_prefix
    ? await db.sql<{ sub: string }[]>`
        SELECT sub FROM members WHERE tenant_id = ${tenant.id} AND sub LIKE ${conn.subject_prefix + '%'}`
    : []
  return [...new Set([...linked.map((r) => r.member_sub), ...minted.map((r) => r.sub)])]
}

// Members who would have no link, other entrance or password once the connection is deleted. The
// caller asks for confirmation instead of refusing, so an SSO-only tenant can still remove it.
export async function membersStrandedByConnectionDeletion(
  db: TenantDb,
  tenant: { id: string; plan: string },
  connectionId: string,
  env?: string | undefined,
): Promise<string[]> {
  const candidates = await membersReachableThroughConnection(db, tenant, connectionId)
  const stranded: string[] = []
  for (const sub of candidates) {
    const [cred] = await db.sql<{ member_sub: string }[]>`
      SELECT member_sub FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`
    if (cred) continue
    if (!(await memberHasAnotherWayIn(db, tenant, sub, { env, excludeConnectionId: connectionId }))) stranded.push(sub)
  }
  return stranded
}

// Persists the admin toggle. The route checks the platform fallback.
export async function setPlatformLoginDisabled(db: TenantDb, tenantId: string, disabled: boolean): Promise<void> {
  await db.sql`
    INSERT INTO tenant_login_prefs (tenant_id, platform_login_disabled)
    VALUES (${tenantId}, ${disabled})
    ON CONFLICT (tenant_id) DO UPDATE SET platform_login_disabled = ${disabled}, updated_at = now()
  `
}
