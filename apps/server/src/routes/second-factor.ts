import type { FastifyInstance } from 'fastify'
import type IORedis from 'ioredis'
import { emit } from '@wikistead/events'
import { auditIfEntitled } from '../audit/sink.js'
import {
  startTotpEnrolment, totpSecretFor, confirmFactor, listFactors, markFactorUsed, deleteFactor,
  discardPendingFactors, startPasskeyEnrolment, hasConfirmedFactor, deleteAllFactors, type FactorKind,
} from '../auth/second-factors.js'
import type { TenantDb } from '../db/index.js'
import { generateTotpSecret, totpUri, verifyTotp } from '../auth/totp.js'
import { spendTotpCounter } from '../auth/second-factors.js'
import {
  secondFactorRequired, wouldStrandTenant, secondFactorStance, acceptedKinds, presentableKinds,
  sessionCameThroughAccountIssuer,
} from '../auth/factor-policy.js'
import { passkeyRegistrationOptions, verifyPasskeyRegistration, storePasskey } from '../auth/passkeys.js'
import { passkeyRemovalOptions, verifyPasskeyForRemoval } from '../auth/passkeys.js'
import { passkeyReauthOptions, verifyPasskeyReauth } from '../auth/passkeys.js'
import { verifyPassword } from '../auth/password-hash.js'
import {
  mintRecoveryCodes, recoverySetStatus, recoveryEnabled, revokeRecoveryCodes, RECOVERY_LOW_THRESHOLD,
} from '../auth/recovery-codes.js'
import { enqueueEmailOutbox } from '../email/outbox.js'
import { coarseDevice } from '../auth/user-agent.js'
import { RECOVERY_MINTED_CLASS } from '../email/security-builder.js'
import { SESSION_COOKIE, destroyOtherOwnSessions, readSession } from '../auth/session.js'
import { isDeclaredAccountIssuer, takeReauthGrant } from '../auth/account-issuer-proof.js'
import { hashSessionId } from '../auth/sign-in-test.js'
import { productName } from '../product-name.js'
import { localLoginEnabled, loginMethodCeiling } from '../auth/login-methods.js'
import { PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH } from '../auth/password-policy.js'
import { problem, tooManyRequests } from '../problem.js'

/** The assertion arrives as a query string. A malformed one is treated as no assertion and never causes a 500. */
function parseAssertion(raw: unknown): unknown {
  if (typeof raw !== 'string') return null
  try { return JSON.parse(raw) } catch { return null }
}

/**
 * Whether this member can sign in with a password: they hold one, the deployment allows `local`, and
 * the tenant has local sign-in on. Same conditions as `POST /auth/local/password`.
 */
async function hasPasswordDoor(db: TenantDb, sub: string): Promise<boolean> {
  if (!loginMethodCeiling().has('local')) return false
  const [pw] = await db.sql<[{ one: number }?]>`SELECT 1 AS one FROM local_credentials WHERE member_sub = ${sub}`
  return !!pw && await localLoginEnabled(db)
}

// Second-factor enrolment, self-scoped like the rest of /me: every query is keyed to `req.user.sub`.
// Enforcing the tenant policy happens elsewhere. This file only lets a member enrol and remove factors.
//
// Removing a confirmed factor requires a code (or assertion) from that factor. Possession works for
// every member regardless of how they sign in, and a stolen session cannot supply it. A lost device is
// handled by an admin reset or the member's own `POST /me/factors/reset`.
//
// Enrolment is only offered to members who can sign in with a password (`appliesToMe`), since IdP
// sign-ins never ask for a product-side factor. The endpoints still accept enrolment from any member,
// because an admin may add a password later.

const num = (env: string | undefined, fallback: number) => {
  const n = Number(env)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/**
 * How many factors one member may hold. A cap instead of paging: a paged list of authenticators would
 * let a member hold factors they cannot see (and so cannot remove).
 */
export const MAX_FACTORS_PER_MEMBER = num(process.env.MAX_FACTORS_PER_MEMBER, 10)

// Same shape as the local login limiter in `auth-local.ts`, but with separate settings so the login
// attempt budget does not also govern factor codes.
export const FACTOR_VERIFY_MAX = num(process.env.FACTOR_VERIFY_MAX, 5)
export const FACTOR_VERIFY_WINDOW_S = num(process.env.FACTOR_VERIFY_WINDOW_S, 15 * 60)
export const FACTOR_VERIFY_LOCK_S = num(process.env.FACTOR_VERIFY_LOCK_S, 30 * 60)

const attemptKey = (tenantId: string, sub: string) => `factor:try:${tenantId}:${sub}`
const lockKey = (tenantId: string, sub: string) => `factor:lock:${tenantId}:${sub}`

/** Read the lock without touching it. Fails closed on a Valkey error, like the login limiter. */
export async function locked(valkey: IORedis, tenantId: string, sub: string): Promise<boolean> {
  try {
    return (await valkey.get(lockKey(tenantId, sub))) !== null
  } catch (err) {
    console.error('[factor] lock unreadable — refusing (fail closed)', err)
    return true
  }
}

/** Count a failure, and lock once the window's budget is gone. */
export async function countFailure(valkey: IORedis, tenantId: string, sub: string): Promise<void> {
  try {
    const n = await valkey.incr(attemptKey(tenantId, sub))
    if (n === 1) await valkey.expire(attemptKey(tenantId, sub), FACTOR_VERIFY_WINDOW_S)
    if (n >= FACTOR_VERIFY_MAX) await valkey.set(lockKey(tenantId, sub), '1', 'EX', FACTOR_VERIFY_LOCK_S)
  } catch (err) {
    console.error('[factor] counter unwritable — a failure went uncounted', err)
  }
}

/** Reset the failure count after a success. */
async function clearFailures(valkey: IORedis, tenantId: string, sub: string): Promise<void> {
  try {
    await valkey.del(attemptKey(tenantId, sub), lockKey(tenantId, sub))
  } catch { /* a stale counter costs the member a wait, never access */ }
}

/**
 * Re-authentication before creating a credential (recovery codes, factor reset, connection linking).
 *
 * Any one proof is enough: a current code from a confirmed TOTP factor, a passkey assertion, the account
 * password, or a fresh sign-in at the account issuer. A session alone is not enough: a stolen session
 * must not be able to mint itself a permanent way past the second factor.
 */
export async function reauthenticated(
  app: FastifyInstance,
  req: { db: TenantDb; tenant: { id: string }; user: { sub: string }; headers: { host?: string }; cookies?: Record<string, string | undefined> },
  proof: { password?: unknown; code?: unknown; passkey?: unknown; issuerReauth?: unknown },
): Promise<boolean> {
  // A single-use grant left by the account issuer's re-authentication callback, keyed to
  // (tenant, member, this session) and consumed with GETDEL. Must be exactly `true`.
  if (proof.issuerReauth === true) {
    const sid = req.cookies?.[SESSION_COOKIE]
    if (sid && await takeReauthGrant(app.valkey, req.tenant.id, req.user.sub, hashSessionId(sid))) return true
  }
  if (typeof proof.password === 'string' && proof.password.length > 0) {
    const [cred] = await req.db.sql<[{ password_hash: string }?]>`
      SELECT password_hash FROM local_credentials WHERE member_sub = ${req.user.sub}`
    if (cred && await verifyPassword(proof.password, cred.password_hash)) return true
  }
  if (typeof proof.code === 'string' && proof.code.length > 0) {
    // `presentableHere` is not applied: this asks whether it is the account holder, which is separate
    // from whether they may sign in from this host.
    const rows = (await listFactors(req.db, req.user.sub)).filter((f) => f.kind === 'totp' && f.confirmedAt)
    for (const r of rows) {
      const secret = await totpSecretFor(req.db, r.id)
      const counter = secret ? verifyTotp(secret, proof.code, Date.now()) : null
      // Spend the counter as sign-in does, so the same code cannot be replayed within its window.
      if (counter !== null && await spendTotpCounter(req.db, r.id, counter)) return true
    }
  }
  if (proof.passkey) {
    return verifyPasskeyReauth(
      { db: req.db, valkey: app.valkey },
      { tenantId: req.tenant.id, memberSub: req.user.sub, host: req.headers.host, response: proof.passkey as never },
    )
  }
  return false
}

export async function secondFactorPlugin(app: FastifyInstance) {
  /** The member's own factors. Never includes a secret. */
  app.get('/me/factors', async (req) => {
    // Each row reports whether it satisfies the tenant's current stance on this host, so the client
    // does not have to reimplement the rule.
    const stance = await secondFactorStance(req.db)
    const usable = new Set(await presentableKinds(req.db, req.user.sub, req.headers.host))
    const accepted = acceptedKinds(stance)
    const factors = (await listFactors(req.db, req.user.sub)).map((f) => ({
      ...f,
      // `off` accepts everything, so no row is marked.
      counts: stance === 'off' ? true : accepted.includes(f.kind) && usable.has(f.kind),
    }))
    const passwordDoor = await hasPasswordDoor(req.db, req.user.sub)
    return {
      factors,
      stance,
      // A second factor is only asked for at password sign-in, never after an IdP sign-in.
      appliesToMe: passwordDoor,
      // Includes the server's password rules so the form shows the same limits.
      password: { canChange: passwordDoor, minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH },
    }
  })

  /**
   * Refuses enrolment of a kind the tenant does not accept (hiding it in the UI is not enough).
   * `off` accepts every kind.
   */
  const kindRefusal = async (db: TenantDb, kind: FactorKind) => {
    const accepted = acceptedKinds(await secondFactorStance(db))
    return accepted.includes(kind)
      ? null
      : {
          statusCode: 409,
          body: {
            error: kind === 'passkey'
              ? 'this workspace asks for an authenticator app, not a passkey'
              : 'this workspace asks for a passkey, not an authenticator app',
            code: 'factor_kind_not_accepted',
          },
        }
  }

  /**
   * Begin a TOTP enrolment. The secret is returned only in this response and is never shown again.
   * The row stays unconfirmed (and uncounted by any policy) until `/confirm` succeeds.
   */
  app.post<{ Body: { label?: string } }>('/me/factors/totp', async (req, reply) => {
    const refused = await kindRefusal(req.db, 'totp')
    if (refused) return reply.code(refused.statusCode).send(refused.body)
    // Drop abandoned starts first. The cap counts pending rows too, so unconfirmed starts cannot grow
    // without bound, and stale ones must not use up the cap.
    await discardPendingFactors(req.db, req.user.sub)
    const [held] = await req.db.sql<[{ n: number }?]>`
      SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${req.user.sub}`
    if ((held?.n ?? 0) >= MAX_FACTORS_PER_MEMBER) {
      return problem(reply, 409, 'factor_limit_reached', `you already have ${MAX_FACTORS_PER_MEMBER} — remove one before adding another`)
    }
    const secret = generateTotpSecret()
    const label = typeof req.body?.label === 'string' ? req.body.label.slice(0, 100) : ''
    const { factorId } = await startTotpEnrolment(req.db, {
      tenantId: req.tenant.id, memberSub: req.user.sub, secret, label,
    })
    // Account name shown in the authenticator app: the email, or the sub when there is none.
    const [row] = await req.db.sql<[{ email: string | null }?]>`
      SELECT email FROM members WHERE sub = ${req.user.sub}`
    const uri = totpUri({ secret, account: row?.email || req.user.sub, issuer: productName() })
    return reply.code(201).send({ factorId, secret, uri })
  })

  /** Confirm a TOTP enrolment with a code generated from the secret. Only then does the factor count. */
  app.post<{ Params: { id: string }; Body: { code?: string } }>('/me/factors/:id/confirm', async (req, reply) => {
    const { id } = req.params
    // Checked again here: pending rows have no TTL, so the policy may have changed since the start.
    const refusedConfirm = await kindRefusal(req.db, 'totp')
    if (refusedConfirm) return reply.code(refusedConfirm.statusCode).send(refusedConfirm.body)
    if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    // Must be the caller's own pending TOTP row. `kind = 'totp'` keeps a passkey enrolment from
    // being reported as a mismatched code.
    const [own] = await req.db.sql<[{ id: string }?]>`
      SELECT id FROM member_factors
      WHERE id = ${id} AND member_sub = ${req.user.sub} AND kind = 'totp' AND confirmed_at IS NULL`
    // Same 404 for "no such factor" and "not yours", so ids cannot be probed.
    if (!own) return problem(reply, 404, 'factor_not_pending', 'no pending enrolment')

    const secret = await totpSecretFor(req.db, id)
    const code = typeof req.body?.code === 'string' ? req.body.code : ''
    const counter = secret ? verifyTotp(secret, code, Date.now()) : null
    if (counter === null) {
      await countFailure(app.valkey, req.tenant.id, req.user.sub)
      return problem(reply, 400, 'factor_code_invalid', 'that code did not match')
    }
    // Record the time step so the code used to confirm cannot also be used to sign in.
    if (!(await spendTotpCounter(req.db, id, counter))) {
      await countFailure(app.valkey, req.tenant.id, req.user.sub)
      return problem(reply, 400, 'factor_code_replayed', 'that code has already been used')
    }
    if (!(await confirmFactor(req.db, id, { send: true, device: coarseDevice(req.headers['user-agent']) }))) {
      return problem(reply, 409, 'factor_not_pending', 'this enrolment is no longer pending')
    }
    await clearFailures(app.valkey, req.tenant.id, req.user.sub)
    await markFactorUsed(req.db, id)
    // Enrolment is audited as well as removal, so the log shows when the account gained a factor.
    await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, {
      actor: `user:${req.user.sub}`, action: 'member.factor_enrolled', target: `member:${req.user.sub}`,
    })).catch((err: unknown) => req.log.warn({ err }, 'factor enrolment audit failed'))
    // Changes to how the account authenticates emit a webhook, like `member.password_enabled`.
    emit({ type: 'member.factor_enrolled', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.user.sub })
    return reply.code(200).send({ confirmed: true })
  })

  /**
   * Begin a passkey enrolment. Same flow as TOTP, but the secret stays in the authenticator, so this
   * returns registration options instead of a key.
   */
  app.post<{ Body: { label?: string } }>('/me/factors/passkey', async (req, reply) => {
    const refused = await kindRefusal(req.db, 'passkey')
    if (refused) return reply.code(refused.statusCode).send(refused.body)
    await discardPendingFactors(req.db, req.user.sub)
    const [held] = await req.db.sql<[{ n: number }?]>`
      SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${req.user.sub}`
    if ((held?.n ?? 0) >= MAX_FACTORS_PER_MEMBER) {
      return problem(reply, 409, 'factor_limit_reached', `you already have ${MAX_FACTORS_PER_MEMBER} — remove one before adding another`)
    }
    const [row] = await req.db.sql<[{ email: string | null }?]>`
      SELECT email FROM members WHERE sub = ${req.user.sub}`
    const options = await passkeyRegistrationOptions(
      { db: req.db, valkey: app.valkey },
      { tenantId: req.tenant.id, memberSub: req.user.sub, memberName: row?.email || req.user.sub, host: req.headers.host },
    )
    const { factorId } = await startPasskeyEnrolment(req.db, {
      tenantId: req.tenant.id, memberSub: req.user.sub,
      label: typeof req.body?.label === 'string' ? req.body.label.slice(0, 100) : '',
    })
    return reply.code(201).send({ factorId, options })
  })

  /** Verify and store the browser's credential, then confirm the factor. */
  app.post<{ Params: { id: string }; Body: { response?: unknown } }>('/me/factors/:id/passkey', async (req, reply) => {
    const { id } = req.params
    const refusedConfirm = await kindRefusal(req.db, 'passkey')
    if (refusedConfirm) return reply.code(refusedConfirm.statusCode).send(refusedConfirm.body)
    if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    const [own] = await req.db.sql<[{ id: string }?]>`
      SELECT id FROM member_factors
      WHERE id = ${id} AND member_sub = ${req.user.sub} AND kind = 'passkey' AND confirmed_at IS NULL`
    if (!own) return problem(reply, 404, 'factor_not_pending', 'no pending enrolment')

    const verified = await verifyPasskeyRegistration(
      { valkey: app.valkey },
      { tenantId: req.tenant.id, memberSub: req.user.sub, host: req.headers.host, response: req.body?.response as never },
    )
    if (!verified) {
      await countFailure(app.valkey, req.tenant.id, req.user.sub)
      return problem(reply, 400, 'passkey_invalid', 'that key could not be registered')
    }
    await storePasskey(req.db, { tenantId: req.tenant.id, factorId: id, passkey: verified })
    if (!(await confirmFactor(req.db, id, { send: true, device: coarseDevice(req.headers['user-agent']) }))) {
      return problem(reply, 409, 'factor_not_pending', 'this enrolment is no longer pending')
    }
    await clearFailures(app.valkey, req.tenant.id, req.user.sub)
    await markFactorUsed(req.db, id)
    // Same event as TOTP enrolment, and the factor kind lives on the row.
    await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, {
      actor: `user:${req.user.sub}`, action: 'member.factor_enrolled', target: `member:${req.user.sub}`,
    })).catch((err: unknown) => req.log.warn({ err }, 'factor enrolment audit failed'))
    emit({ type: 'member.factor_enrolled', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.user.sub })
    return reply.code(200).send({ confirmed: true })
  })

  /**
   * Challenge for removing a passkey. POST because it stores a challenge. A cacheable GET could let a
   * proxy hand the same challenge to another caller.
   */
  app.post<{ Params: { id: string } }>('/me/factors/:id/remove-challenge', async (req, reply) => {
    const [own] = await req.db.sql<[{ kind: string; confirmed_at: Date | null }?]>`
      SELECT kind, confirmed_at FROM member_factors WHERE id = ${req.params.id} AND member_sub = ${req.user.sub}`
    // Same 404 for "not yours" and "does not exist".
    if (!own) return problem(reply, 404, 'factor_not_found', 'no such factor')
    // TOTP factors are removed with a code instead of an assertion.
    if (own.kind !== 'passkey' || !own.confirmed_at) {
      return problem(reply, 400, 'factor_wrong_proof', 'this factor is not removed with a key')
    }
    const options = await passkeyRemovalOptions(
      { db: req.db, valkey: app.valkey },
      { tenantId: req.tenant.id, memberSub: req.user.sub, factorId: req.params.id, host: req.headers.host },
    )
    if (!options) return problem(reply, 404, 'factor_not_found', 'no such factor')
    return reply.code(200).send({ options })
  })

  /**
   * Rename a factor (confirmed or pending). No possession proof: a label grants nothing and touches no
   * secret.
   */
  app.patch<{ Params: { id: string }; Body: { label?: string } }>('/me/factors/:id', async (req, reply) => {
    if (typeof req.body?.label !== 'string') {
      return problem(reply, 400, 'factor_label_required', 'label is required')
    }
    // Same truncation as enrolment.
    const label = req.body.label.slice(0, 100)
    // Scoped to the caller, with the same 404 as DELETE for "no such factor" and "not yours".
    const [own] = await req.db.sql<[{ id: string }?]>`
      UPDATE member_factors SET label = ${label}
      WHERE id = ${req.params.id} AND member_sub = ${req.user.sub} RETURNING id`
    if (!own) return problem(reply, 404, 'factor_not_found', 'no such factor')

    // Not audited: renaming does not change how the account can sign in.
    return reply.code(204).send()
  })

  // ── recovery codes ──────────────────────────────────────────────────────────────────────────────
  //
  // Self-scoped. There is deliberately no admin route to mint another member's codes: that would create
  // a credential the account holder never saw.

  /**
   * Status of the member's recovery set: how many are left and when it was made. Never returns codes,
   * so no re-authentication is needed.
   */
  app.get('/me/recovery-codes', async (req) => {
    const status = await recoverySetStatus(req.db, req.user.sub)
    // Whether the member has a password, so the re-authentication form only offers proofs they can
    // give. Existence only, and the hash is never selected.
    const [pw] = await req.db.sql<[{ one: number }?]>`
      SELECT 1 AS one FROM local_credentials WHERE member_sub = ${req.user.sub}`
    // `low` uses the same threshold as sign-in, so both screens agree on when to suggest a new set.
    const low = status.remaining > 0 && status.remaining <= RECOVERY_LOW_THRESHOLD
    // Whether this session can re-authenticate at the account issuer (it signed in through it).
    const sid = (req.cookies as Record<string, string | undefined> | undefined)?.[SESSION_COOKIE]
    const sess = sid ? await readSession(app.valkey, sid) : null
    const issuerReauth = !!sess && sess.sub === req.user.sub && sessionCameThroughAccountIssuer(sess) && isDeclaredAccountIssuer(true)
    return { ...status, low, enabled: recoveryEnabled(), hasPassword: !!pw, issuerReauth }
  })

  /** Passkey challenge for re-authenticating before minting. POST for the same reason as remove-challenge. */
  app.post('/me/recovery-codes/challenge', async (req, reply) => {
    const options = await passkeyReauthOptions(
      { db: req.db, valkey: app.valkey },
      { tenantId: req.tenant.id, memberSub: req.user.sub, host: req.headers.host },
    )
    if (!options) return problem(reply, 404, 'passkey_none', 'no passkey registered')
    return reply.code(200).send({ options })
  })

  /**
   * Mint (or re-mint) a recovery set. The old set is revoked in the same transaction, so at most one set
   * is live. The response is the only place the plaintext codes appear, and the event carries only the count.
   */
  app.post<{ Body: { password?: unknown; code?: unknown; passkey?: unknown } }>('/me/recovery-codes', async (req, reply) => {
    // When the operator has turned recovery codes off, the admin reset is the only way back in.
    if (!recoveryEnabled()) {
      return problem(reply, 409, 'recovery_disabled', 'recovery codes are turned off for this deployment')
    }
    if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    // Requires a confirmed factor, since without one there is nothing to recover. Uses
    // `hasConfirmedFactor` where `presentableKinds` would be wrong: a member whose passkey no longer works on this host
    // after a domain move is exactly who needs codes.
    if (!(await hasConfirmedFactor(req.db, req.user.sub))) {
      return problem(reply, 409, 'recovery_no_factors', 'enrol a second factor first — recovery codes are the way back past one')
    }
    if (!(await reauthenticated(app, req as never, req.body ?? {}))) {
      await countFailure(app.valkey, req.tenant.id, req.user.sub)
      return problem(reply, 401, 'reauth_required', 'confirm it is you: a code from your authenticator, your passkey, or your password')
    }
    await clearFailures(app.valkey, req.tenant.id, req.user.sub)

    const had = await recoverySetStatus(req.db, req.user.sub)
    const codes = await mintRecoveryCodes(req.db, { tenantId: req.tenant.id, memberSub: req.user.sub })
    await req.db.tx(async (tx) => {
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'member.recovery_codes_minted', target: `member:${req.user.sub}`,
      })
      // Revoking the previous set gets its own audit entry.
      if (had.remaining > 0) {
        await auditIfEntitled(tx, req.tenant, {
          actor: `user:${req.user.sub}`, action: 'member.recovery_codes_revoked', target: `member:${req.user.sub}`,
        })
      }
    }).catch((err: unknown) => req.log.warn({ err }, 'recovery code mint audit failed'))
    // Notify the member: an unexpected mint means someone else may hold their session.
    await enqueueEmailOutbox([{ tenantId: req.tenant.id, memberSub: req.user.sub, class: RECOVERY_MINTED_CLASS, deviceLabel: coarseDevice(req.headers['user-agent']) }])
      .catch((err: unknown) => req.log.warn({ err }, 'recovery-code mint notice could not be queued'))
    emit({
      type: 'member.recovery_codes_minted', tenantId: req.tenant.id, actorId: req.user.sub,
      targetSub: req.user.sub, count: codes.length,
    })
    if (had.remaining > 0) {
      emit({
        type: 'member.recovery_codes_revoked', tenantId: req.tenant.id, actorId: req.user.sub,
        targetSub: req.user.sub, reason: 're-mint',
      })
    }
    return reply.code(201).send({ codes })
  })

  /**
   * Self-service reset of every second factor, for when a device may be compromised or lost (a lost
   * factor cannot be removed individually, since DELETE requires possession).
   *
   * Deletes all factors and revokes the recovery set in one transaction with the audit entries, ends
   * every other session (not the current one), and respects the tenant floor (`wouldStrandTenant`).
   * Requires the same re-authentication as minting.
   */
  app.post<{ Body: { password?: unknown; code?: unknown; passkey?: unknown } }>('/me/factors/reset', async (req, reply) => {
    if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    if (!(await reauthenticated(app, req as never, req.body ?? {}))) {
      await countFailure(app.valkey, req.tenant.id, req.user.sub)
      return problem(reply, 401, 'reauth_required', 'confirm it is you: a code from your authenticator, your passkey, or your password')
    }
    await clearFailures(app.valkey, req.tenant.id, req.user.sub)
    if (await secondFactorRequired(req.db)
        && await wouldStrandTenant(req.db, { memberSub: req.user.sub, factorId: null, host: req.headers.host })) {
      return problem(reply, 409, 'last_admin_factor', 'you are the last admin who can sign in under this tenant\'s second-factor requirement — turn the requirement off before resetting your second factors')
    }

    let revokedCodes = 0
    const removed = await req.db.tx(async (tx) => {
      const n = await deleteAllFactors({ sql: tx } as never, req.user.sub, { send: true, device: coarseDevice(req.headers['user-agent']) }, 'self')
      revokedCodes = await revokeRecoveryCodes({ sql: tx } as never, req.user.sub)
      // `actor === target` distinguishes this from an admin reset.
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'member.factors_reset', target: `member:${req.user.sub}`,
      })
      if (revokedCodes > 0) {
        await auditIfEntitled(tx, req.tenant, {
          actor: `user:${req.user.sub}`, action: 'member.recovery_codes_revoked', target: `member:${req.user.sub}`,
        })
      }
      return n
    })
    await destroyOtherOwnSessions(app.valkey, req.tenant.id, req.user.sub, req.cookies?.[SESSION_COOKIE] ?? '')
    emit({
      type: 'member.factors_reset', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.user.sub,
      count: removed, reason: 'self',
    })
    if (revokedCodes > 0) {
      emit({
        type: 'member.recovery_codes_revoked', tenantId: req.tenant.id, actorId: req.user.sub,
        targetSub: req.user.sub, reason: 'self_reset',
      })
    }
    return reply.code(200).send({ factorsRemoved: removed, recoveryCodesRevoked: revokedCodes })
  })

  /**
   * Remove a factor. A confirmed one needs proof from that factor. A pending one guards nothing yet, so
   * it can be removed freely (otherwise an abandoned enrolment could never be cleared).
   */
  app.delete<{ Params: { id: string }; Querystring: { code?: string; passkey?: string } }>('/me/factors/:id', async (req, reply) => {
    const { id } = req.params
    if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    // Same 404 for "no such factor" and "not yours", so ids cannot be probed.
    const [own] = await req.db.sql<[{ id: string; kind: string; confirmed_at: Date | null }?]>`
      SELECT id, kind, confirmed_at FROM member_factors WHERE id = ${id} AND member_sub = ${req.user.sub}`
    if (!own) return problem(reply, 404, 'factor_not_found', 'no such factor')

    if (own.confirmed_at && await secondFactorRequired(req.db)
        && await wouldStrandTenant(req.db, { memberSub: req.user.sub, factorId: id, host: req.headers.host })) {
      // The last admin who can satisfy the policy may not remove their factor. The message names both
      // ways out.
      return problem(reply, 409, 'last_admin_factor', 'you are the last admin who can sign in under this tenant\'s second-factor requirement — enrol another authenticator, or turn the requirement off, before removing this one')
    }

    if (own.confirmed_at) {
      // Proof must come from the factor being removed, so that one factor cannot remove another.
      const proved = own.kind === 'passkey'
        ? await verifyPasskeyForRemoval(
            { db: req.db, valkey: app.valkey },
            { tenantId: req.tenant.id, memberSub: req.user.sub, factorId: id, host: req.headers.host,
              response: parseAssertion(req.query?.passkey) as never },
          )
        : await (async () => {
            const secret = await totpSecretFor(req.db, id)
            const code = typeof req.query?.code === 'string' ? req.query.code : ''
            return secret !== null && verifyTotp(secret, code, Date.now()) !== null
          })()
      if (!proved) {
        await countFailure(app.valkey, req.tenant.id, req.user.sub)
        return own.kind === 'passkey'
          ? problem(reply, 400, 'passkey_invalid', 'use this key to confirm removing it')
          : problem(reply, 400, 'factor_code_invalid', 'enter a current code from this authenticator to remove it')
      }
    }

    if (!(await deleteFactor(req.db, req.user.sub, id, { send: true, device: coarseDevice(req.headers['user-agent']) }))) {
      return problem(reply, 404, 'factor_not_found', 'no such factor')
    }
    await clearFailures(app.valkey, req.tenant.id, req.user.sub)
    // Only confirmed factors are audited. Clearing an abandoned enrolment is not a security event.
    if (own.confirmed_at) {
      await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'member.factor_removed', target: `member:${req.user.sub}`,
      })).catch((err: unknown) => req.log.warn({ err }, 'factor removal audit failed'))
      emit({ type: 'member.factor_removed', tenantId: req.tenant.id, actorId: req.user.sub, targetSub: req.user.sub })
    }
    return reply.code(204).send()
  })
}
