// The second-factor policy: what each kind of sign-in admits, and which stance a tenant may set.
//
// Note that a session with no recorded door means `local`, while federated sign-ins are outside the
// policy. "No factor recorded" must not by itself prompt for one.
import type { TenantDb } from '../db/index.js'
import { doorOf, type SessionData, type SessionDoor } from './session.js'
import { rpIdFromHost } from './passkeys.js'
import type { FactorKind } from './second-factors.js'

/** What a request may do about a session, once the policy is on. */
export type FactorVerdict =
  /** proceed: the policy is off, does not cover this door, or was satisfied */
  | 'admit'
  /** the member must enrol or present a factor first */
  | 'require-factor'

export type PolicyInput = {
  /** whether this tenant requires a second factor */
  policyOn: boolean
  door: SessionDoor
}

/**
 * The decision table.
 *
 *   policy off     → admit.
 *   local+factor   → admit, the factor was presented at sign-in.
 *   federated      → admit, the product cannot verify what the IdP asked for.
 *   operator       → admit, the break-glass path for a self-hoster who lost every authenticator.
 *   local          → require-factor.
 *   (absent)       → `doorOf` reads it as `local`, so old cookies do not bypass the policy.
 */
export function factorVerdict({ policyOn, door }: PolicyInput): FactorVerdict {
  if (!policyOn) return 'admit'
  switch (door) {
    case 'local+factor':
    case 'federated':
    case 'operator':
      return 'admit'
    case 'local':
    case 'account': // the account issuer said no second factor was used
      return 'require-factor'
    case 'account+factor':
      return 'admit' // the kind is checked where the amr is read (`accountAmrMeets`), before the door is written
  }
}

// ── the account issuer's amr ────────────────────────────────────────────────────────────────────

/**
 * Factor kinds an account issuer's `amr` shows (RFC 8176 §2): `otp` → TOTP, `swk` / `hwk` → passkey.
 * They only count with `mfa`. Apply this only to the platform connection of a deployment that sets
 * PLATFORM_OIDC_SUBJECT_NAMESPACE; a tenant IdP's `amr` is not trusted.
 */
export function accountAmrKinds(amr: readonly string[] | null | undefined): { mfa: boolean; kinds: FactorKind[] } {
  const list = Array.isArray(amr) ? amr : []
  const kinds: FactorKind[] = []
  if (list.includes('otp')) kinds.push('totp')
  if (list.includes('swk') || list.includes('hwk')) kinds.push('passkey')
  return { mfa: list.includes('mfa'), kinds }
}

/**
 * Does this `amr` meet the stance? `off` asks nothing, `any` needs `mfa`, `totp` / `passkey` need `mfa`
 * and the matching kind. A recovery-code sign-in (`["pwd","mfa"]`) meets `any` only.
 */
export function accountAmrMeets(stance: FactorStance, amr: readonly string[] | null | undefined): boolean {
  if (stance === 'off') return true
  const { mfa, kinds } = accountAmrKinds(amr)
  if (!mfa) return false
  if (stance === 'any') return true
  return acceptedKinds(stance).some((k) => kinds.includes(k))
}

/** `account+factor` exactly when the `amr` shows a second factor. */
export const accountDoorFor = (amr: readonly string[] | null | undefined): 'account' | 'account+factor' =>
  accountAmrKinds(amr).mfa ? 'account+factor' : 'account'

/**
 * Whether the session came through the account issuer and may re-authenticate there. Callers use this
 * instead of reading the door themselves.
 */
export const sessionCameThroughAccountIssuer = (s: Pick<SessionData, 'door'>): boolean => {
  const door = doorOf(s)
  return door === 'account' || door === 'account+factor'
}

/** The caller for the admin floor. `accountAmr` is set only on an `account+factor` session. */
export const floorCallerOf = (s: Pick<SessionData, 'door' | 'amr'> | null): FloorCaller =>
  ({ accountAmr: s && doorOf(s) === 'account+factor' ? (s.amr ?? []) : null })

/** `factorVerdict` for a session. */
export const sessionVerdict = (s: Pick<SessionData, 'door'>, policyOn: boolean): FactorVerdict =>
  factorVerdict({ policyOn, door: doorOf(s) })

/**
 * Principals the policy does not cover. API keys and bearer tokens are credentials the member created
 * after authenticating, and guests have no subject to attach a factor to.
 */
export const PRINCIPALS_OUTSIDE_POLICY = ['api-key', 'oidc-bearer', 'mcp-oauth', 'dev-token', 'guest'] as const

// ── the tenant's stance, and who may set it ──────────────────────────────────────────────────

/** Whether this tenant requires a second factor. A tenant with no login-prefs row does not. */
export async function secondFactorRequired(db: TenantDb): Promise<boolean> {
  return (await secondFactorStance(db)) !== 'off'
}

/** Which factor kinds the tenant accepts. `off` requires nothing (it is not the empty set). */
export type FactorStance = 'off' | 'any' | 'passkey' | 'totp'

export async function secondFactorStance(db: TenantDb): Promise<FactorStance> {
  const [row] = await db.sql<[{ second_factor_kinds: string }?]>`
    SELECT second_factor_kinds FROM tenant_login_prefs LIMIT 1`
  const v = row?.second_factor_kinds
  // Unknown values (a newer deployment, a half-applied migration) read as `off` so no one is locked out.
  return v === 'any' || v === 'passkey' || v === 'totp' ? v : 'off'
}

/** The kinds a stance accepts. `off` accepts everything because it asks for nothing. */
export const acceptedKinds = (stance: FactorStance): FactorKind[] =>
  stance === 'passkey' ? ['passkey'] : stance === 'totp' ? ['totp'] : ['totp', 'passkey']

/**
 * How many admin factors must satisfy a stance before it can be selected. `passkey` needs two because a
 * passkey cannot be backed up by writing it down. Counted in keys, so one admin with two is enough.
 */
export const floorFor = (stance: FactorStance): number => (stance === 'passkey' ? 2 : 1)

/**
 * Factor kinds that can be enrolled without a session, from the interstitial. A member with nothing
 * enrolled gets no session, so a stance that accepts none of these could never be satisfied. Keep the
 * list in step with those routes.
 */
export const INTERSTITIAL_MINTS: FactorKind[] = ['totp', 'passkey']

export const interstitialCanMint = (stance: FactorStance): boolean =>
  acceptedKinds(stance).some((k) => INTERSTITIAL_MINTS.includes(k))

/**
 * The factor policy is available on every plan, so this always returns true. It stays as the single
 * place an entitlement check would go.
 */
export function mfaPolicyEntitled(_tenant: { plan: string }): boolean {
  return true
}

/**
 * SQL condition for a factor the member can present at this host: confirmed, and for a passkey, made
 * for this RP ID (after a domain move old keys cannot answer). TOTP works on any host. Every "does this
 * factor count" query must embed this fragment.
 */
export function presentableHere(db: TenantDb, host: string | undefined) {
  const rpId = rpIdFromHost(host)
  return db.sql`
    f.confirmed_at IS NOT NULL AND (
      f.kind <> 'passkey'
      OR EXISTS (SELECT 1 FROM member_passkeys p WHERE p.factor_id = f.id AND p.rp_id = ${rpId}))`
}

/**
 * Whether the member holds anything a reset would clear. Unlike `presentableHere` this ignores the host:
 * a member whose passkeys are all from an old host needs the reset most. Unconfirmed enrolments do not
 * count.
 */
export function holdsAConfirmedFactor(db: TenantDb) {
  return db.sql`
    EXISTS (SELECT 1 FROM member_factors f
            WHERE f.member_sub = m.sub AND f.confirmed_at IS NOT NULL)`
}

/** The distinct factor kinds this member can present at this host. */
export async function presentableKinds(
  db: TenantDb, memberSub: string, host: string | undefined,
): Promise<FactorKind[]> {
  const rows = await db.sql<{ kind: FactorKind }[]>`
    SELECT DISTINCT f.kind FROM member_factors f
    WHERE f.member_sub = ${memberSub} AND ${presentableHere(db, host)}`
  return rows.map((r) => r.kind)
}

/**
 * How many confirmed, presentable factors of the accepted kinds the tenant's admins hold. This is the
 * precondition for turning the policy on. Only `members.role = 'admin'` counts, because custom roles with admin
 * capabilities would need an FGA call per member.
 */
export async function adminFactorCount(
  db: TenantDb, stance: FactorStance, host: string | undefined,
): Promise<number> {
  const kinds = acceptedKinds(stance)
  const [row] = await db.sql<[{ n: number }?]>`
    SELECT count(*)::int AS n
    FROM members m
    JOIN member_factors f ON f.member_sub = m.sub AND ${presentableHere(db, host)}
    WHERE m.role = 'admin' AND m.deactivated_at IS NULL AND f.kind = ANY(${kinds})`
  return row?.n ?? 0
}

/**
 * The acting admin as the floor sees them. `accountAmr` is the `amr` of their current `account+factor`
 * session, or null. The account's factors live on the issuer, so this assertion is all this side has.
 */
export interface FloorCaller { accountAmr: readonly string[] | null }

/** Adds one to the floor count when the caller's account sign-in meets the stance. */
export const callerFloorCredit = (stance: FactorStance, caller?: FloorCaller): number =>
  stance !== 'off' && caller?.accountAmr && accountAmrMeets(stance, caller.accountAmr) ? 1 : 0

/** Whether the stance's floor is met. */
export async function floorMet(
  db: TenantDb, stance: FactorStance, host: string | undefined, caller?: FloorCaller,
): Promise<boolean> {
  if (stance === 'off') return true // nothing is required, so nobody has to be able to satisfy it
  return (await adminFactorCount(db, stance, host)) + callerFloorCredit(stance, caller) >= floorFor(stance)
}

/**
 * Why this stance may not be written, or null. Shared by the GET (to disable options) and the PATCH (to
 * refuse them) so the two cannot disagree. The refusal code names the floor that is not met.
 */
export type StanceRefusal = { code: string; message: string }

export async function stanceRefusal(
  db: TenantDb, stance: FactorStance, host: string | undefined, caller?: FloorCaller,
): Promise<StanceRefusal | null> {
  if (stance === 'off') return null // nothing is required
  if (!(await floorMet(db, stance, host, caller))) {
    // Selecting a stance no admin can satisfy would lock out whoever could undo it.
    return stance === 'passkey'
      ? {
          // From `floorFor`, so the message follows the floor.
          code: 'admin_passkey_floor',
          message: `enrol at least ${floorFor('passkey')} passkeys on admin accounts before requiring passkeys — a passkey cannot be written down, so one is a single accident away from locking the workspace.`,
        }
      : stance === 'totp'
        ? {
            code: 'admin_totp_floor',
            message: 'enrol an authenticator app on an admin account before requiring one — an admin whose only factor is a passkey could not satisfy this.',
          }
        : {
            code: 'admin_factor_required',
            message: 'enrol a second factor on at least one admin account before requiring one — otherwise the requirement locks out the people who could turn it off.',
          }
  }
  // Members with nothing enrolled can only add a factor from the interstitial.
  if (!interstitialCanMint(stance)) {
    return {
      code: 'stance_unreachable',
      message: 'nobody could enrol what this stance asks for: a member with nothing enrolled has no way to add one.',
    }
  }
  // With one member, losing the only key would leave nobody to let them back in.
  if (stance === 'passkey') {
    const [seats] = await db.sql<[{ n: number }?]>`
      SELECT count(*)::int AS n FROM members WHERE deactivated_at IS NULL`
    if ((seats?.n ?? 0) < 2) {
      return {
        code: 'passkey_needs_second_member',
        message: 'requiring passkeys needs a second person in the workspace: losing the only key would leave nobody able to sign in.',
      }
    }
  }
  return null
}

/** Whether the requirement may be turned on at all. */
export async function adminWithFactorCount(db: TenantDb, host: string | undefined): Promise<number> {
  return adminFactorCount(db, 'any', host)
}

/**
 * Members holding nothing this stance accepts, whose sessions are revoked when it is written. Narrowing
 * `any` to `passkey` therefore includes TOTP-only members. Deactivated members are included.
 * `destroyUnsatisfiedSessions` decides by door which sessions actually go.
 */
export async function membersUnsatisfiedBy(
  db: TenantDb, stance: FactorStance, host: string | undefined,
): Promise<string[]> {
  if (stance === 'off') return [] // a stance that asks for nothing leaves nobody unsatisfied
  const kinds = acceptedKinds(stance)
  const rows = await db.sql<{ sub: string }[]>`
    SELECT m.sub FROM members m
    WHERE NOT EXISTS (
      SELECT 1 FROM member_factors f
      WHERE f.member_sub = m.sub AND f.kind = ANY(${kinds}) AND ${presentableHere(db, host)})`
  return rows.map((r) => r.sub)
}

/**
 * Whether removing the factor would drop the tenant's admins below the stance's floor. The counterpart
 * of the precondition for turning the policy on. A member with another accepted factor can remove one.
 */
export async function wouldStrandTenant(
  db: TenantDb,
  /** `factorId: null` means removing every factor the member holds (self-reset). */
  args: { memberSub: string; factorId: string | null; host: string | undefined },
): Promise<boolean> {
  // Count only accepted kinds. Otherwise admin passkeys could be deleted one at a time while a TOTP
  // still counted as "someone holds a factor".
  const stance = await secondFactorStance(db)
  if (stance === 'off') return false // nothing is required, so nothing can be stranded
  const kinds = acceptedKinds(stance)
  const [row] = await db.sql<[{ mine: number; others: number }?]>`
    SELECT
      (SELECT count(*)::int FROM member_factors f
        WHERE f.member_sub = ${args.memberSub} AND f.kind = ANY(${kinds}) AND ${presentableHere(db, args.host)}
          AND ${args.factorId}::text IS NOT NULL AND f.id <> ${args.factorId}) AS mine,
      (SELECT count(*)::int FROM members m
        JOIN member_factors f ON f.member_sub = m.sub AND f.kind = ANY(${kinds}) AND ${presentableHere(db, args.host)}
        WHERE m.role = 'admin' AND m.deactivated_at IS NULL AND m.sub <> ${args.memberSub}) AS others`
  if (!row) return false
  // The floor counts factors.
  if (row.others + row.mine >= floorFor(stance)) return false
  // Only an admin can strand a tenant.
  const [me] = await db.sql<[{ role: string }?]>`SELECT role FROM members WHERE sub = ${args.memberSub}`
  return me?.role === 'admin'
}
