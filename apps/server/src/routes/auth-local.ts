// Password sign-in, invites, resets and second factors for local members.
//
// Every sign-in refusal (unknown identifier, wrong password, cap reached, deactivated, local login off)
// returns the same 401 after a real scrypt verification, so timing does not reveal whether an account
// exists. There is no per-address lockout. Throttling lives in ../auth/signin-throttle.ts.
import type { FastifyInstance, FastifyReply } from 'fastify'
import type IORedis from 'ioredis'
import { emit } from '@wikistead/events'
import { auditIfEntitled } from '../audit/sink.js'
import { SESSION_COOKIE, destroyMemberSessions, establishMemberSession, sessionCookieOptions, tenantMailLang } from '../auth/session.js'
import { FACTOR_COOKIE, createFactorSession, readFactorSession, destroyFactorSession, factorCookieOptions } from '../auth/factor-session.js'
import {
  passkeyAuthenticationOptions, verifyPasskeyAssertion, passkeyRegistrationOptions, verifyPasskeyRegistration,
  storePasskey,
} from '../auth/passkeys.js'
import { secondFactorRequired, presentableHere, secondFactorStance, presentableKinds, acceptedKinds } from '../auth/factor-policy.js'
import {
  totpSecretFor, spendTotpCounter, markFactorUsed, startTotpEnrolment, confirmFactor,
  startPasskeyEnrolment, discardPendingFactors, type FactorKind,
} from '../auth/second-factors.js'
import { MAX_FACTORS_PER_MEMBER } from './second-factor.js'
import type { TenantDb } from '../db/index.js'
import { verifyTotp, generateTotpSecret, totpUri } from '../auth/totp.js'
import { localLoginEnabled, loginMethodCeiling } from '../auth/login-methods.js'
import { hashPassword, verifyPassword, needsRehash, dummyHash } from '../auth/password-hash.js'
import { safeReturnTo } from '../auth/return-to.js'
import { coarseDevice } from '../auth/user-agent.js'
import { noticeSecurityChange } from '../email/security-notice.js'
import { PASSWORD_CHANGED_CLASS } from '../email/security-classes.js'
import { validatePasswordPolicy, PASSWORD_MIN_LENGTH } from '../auth/password-policy.js'
import { checkPasswordBlocklist } from '../auth/password-blocklist.js'
import { productName } from '../product-name.js'
import { signinThrottleLimits, signinThrottleKeys, signinAccountKeys, precheckSignin, recordSigninFailure, recordSigninSuccess } from '../auth/signin-throttle.js'
import { spendRecoveryCode, recoveryCodesUsable, RECOVERY_LOW_THRESHOLD } from '../auth/recovery-codes.js'
import { enqueueEmailOutbox } from '../email/outbox.js'
import { RECOVERY_USED_CLASS } from '../email/security-builder.js'
import { tenantBaseUrl, noAddressReason } from '../email/base-url.js'
import { mailBranding } from '../email/branding.js'
import { inviteCodeMessage } from '../email/invite-message.js'
import { resetMessage } from '../email/reset-message.js'
import { canDeliverMail } from '../email/index.js'
import { resolveMailLocale } from '../locale.js'
import { markMemberUndeliverable } from '../email/undeliverable.js'
import { isEmailSuppressedError } from '@wikistead/hooks'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'

const BREACHED_DETAIL = 'that password appears in a list of breached or commonly used passwords'

// Limits for the routes around the password (invite acceptance, reset, second factor, enrolment).
// Each is keyed by source or by an already-authenticated subject, so a stranger cannot lock anyone
// out. Env-overridable so test suites running from one address do not trip them.
const num = (env: string | undefined, fallback: number) => {
  const n = Number(env)
  return Number.isFinite(n) && n > 0 ? n : fallback
}
export const LOCAL_LOGIN_ID_MAX = num(process.env.LOCAL_LOGIN_ID_MAX, 5)
export const LOCAL_LOGIN_IP_MAX = num(process.env.LOCAL_LOGIN_IP_MAX, 30)
export const LOCAL_LOGIN_WINDOW_S = num(process.env.LOCAL_LOGIN_WINDOW_S, 15 * 60)
export const LOCAL_LOGIN_LOCK_S = num(process.env.LOCAL_LOGIN_LOCK_S, 30 * 60)
// Tighter than the login limit: it bounds how often an address can be mailed.
export const RESET_REQ_ADDR_MAX = num(process.env.LOCAL_RESET_ADDR_MAX, 3)
// RFC 5321's maximum address length. Longer identifiers cannot match and would otherwise end up in
// Valkey keys and webhook payloads.
export const MAX_IDENTIFIER_LEN = 320
// Per-tenant throttle namespace for password sign-in.
export const localSigninNs = (tenantId: string) => `local:${tenantId}`
/** Throttle limits for password sign-in (../auth/signin-throttle.ts). */
export const localSigninLimits = (env: NodeJS.ProcessEnv = process.env) => signinThrottleLimits({
  pairFree: env.LOCAL_LOGIN_PAIR_FREE,
  ipFree: env.LOCAL_LOGIN_IP_FREE,
  baseDelayS: env.LOCAL_LOGIN_BASE_DELAY_S,
  maxDelayS: env.LOCAL_LOGIN_MAX_DELAY_S,
  accountMax: env.LOCAL_LOGIN_ACCOUNT_MAX,
})

// Read a counter without incrementing. Fails closed if Valkey is unavailable, and logs it.
async function overLimit(valkey: IORedis, key: string, max: number): Promise<boolean> {
  try {
    const n = Number(await valkey.get(key))
    return Number.isFinite(n) && n >= max
  } catch (err) {
    console.error('[auth:local] rate counter unreadable — refusing (fail closed)', err)
    return true
  }
}

// Count a failure in a fixed window: the first hit sets the expiry.
async function countFailure(valkey: IORedis, key: string, windowS: number): Promise<void> {
  try {
    const n = await valkey.incr(key)
    if (n === 1) await valkey.expire(key, windowS)
  } catch (err) {
    console.error('[auth:local] rate counter unwritable — a failure went uncounted', err)
  }
}

// Login-CSRF guard: a cross-site form must not sign a victim into an attacker's account. A request
// with neither header is refused, since every browser sends at least one.
export function sameOriginOk(headers: Record<string, unknown>, host: string | undefined): boolean {
  const fetchSite = headers['sec-fetch-site']
  if (typeof fetchSite === 'string') return fetchSite === 'same-origin' || fetchSite === 'none'
  const origin = headers.origin
  if (typeof origin === 'string' && host) {
    try { return new URL(origin).host === host } catch { return false }
  }
  return false
}

export async function authLocalPlugin(app: FastifyInstance) {
  // Whether this tenant can send mail, resolved through the same tenant-aware driver every send uses.
  const mailDeliverableFor = async (req: { tenant: { id: string; plan: string }; server: FastifyInstance }) => {
    const { resolveTenantEmailDriver } = await import('@wikistead/hooks')
    return canDeliverMail(resolveTenantEmailDriver({ tenantId: req.tenant.id, plan: req.tenant.plan, kind: 'invite' }, req.server.email))
  }

  // Tells the landing page whether to send the person to an IdP or ask for a password. Holding the
  // token is the capability, so this discloses nothing new. Dead tokens get the usual 404.
  app.get<{ Querystring: { token?: string } }>('/auth/invite-kind', { config: { public: true } }, async (req, reply) => {
    const token = (req.query?.token ?? '').trim()
    if (!token) return problem(reply, 404, 'not_found', 'invite not available')
    const { hashInviteToken } = await import('../auth/invites.js')
    const [row] = await req.db.sql<{ kind: string }[]>`
      SELECT kind FROM invites
       WHERE token_hash = ${hashInviteToken(token)} AND status = 'pending' AND expires_at > now()`
    if (!row) return problem(reply, 404, 'not_found', 'invite not available')
    return { kind: row.kind }
  })

  // Sign-in methods this invite can be accepted through right now, based on what the tenant offers
  // at acceptance time. Also returns the invited address so
  // the page can say which account to use. Dead tokens get the usual 404.
  app.get<{ Querystring: { token?: string } }>('/auth/invite-doors', { config: { public: true } }, async (req, reply) => {
    const token = (req.query?.token ?? '').trim()
    if (!token) return problem(reply, 404, 'not_found', 'invite not available')
    const { hashInviteToken, resolveInviteDoors } = await import('../auth/invites.js')
    // A workspace invite link: no address, role is always member, and the allowed domains are shown
    // up front. Failed lookups are rate-limited per source.
    const { isInviteLinkToken, describeInviteLink } = await import('../auth/invite-links.js')
    if (isInviteLinkToken(token)) {
      const ipKey = `rl:invite-link:lookup:${req.tenant.id}:${req.ip}`
      if (await overLimit(app.valkey, ipKey, LOCAL_LOGIN_IP_MAX)) return problem(reply, 404, 'not_found', 'invite not available')
      const link = await describeInviteLink(req.db.sql, req.tenant.id, token)
      if (!link) {
        await countFailure(app.valkey, ipKey, LOCAL_LOGIN_WINDOW_S)
        return problem(reply, 404, 'not_found', 'invite not available')
      }
      const linkDoors = await resolveInviteDoors(req.db, req.tenant, { email: null, operatorIssued: false, link: true })
      // Password joining through a link always needs a mailed code, so it requires working mail.
      const linkPassword = linkDoors.password && (await mailDeliverableFor(req))
      const [linkSettings] = await req.db.sql<{ display_name: string | null }[]>`SELECT display_name FROM tenant_settings LIMIT 1`
      return {
        kind: 'link', email: null, password: linkPassword, passwordNeedsCode: linkPassword, connections: linkDoors.connections,
        workspace: linkSettings?.display_name?.trim() || req.tenant.slug,
        role: 'member', roleKind: 'builtin', inviter: null, allowedDomains: link.allowedDomains,
        requireApproval: link.requireApproval,
      }
    }
    const [row] = await req.db.sql<{ email: string | null; operator_issued: boolean; role: string; role_id: string | null; invited_by: string }[]>`
      SELECT email, operator_issued, role, role_id, invited_by FROM invites
       WHERE token_hash = ${hashInviteToken(token)} AND status = 'pending' AND expires_at > now()`
    if (!row) return problem(reply, 404, 'not_found', 'invite not available')
    const doors = await resolveInviteDoors(req.db, req.tenant, { email: row.email, operatorIssued: row.operator_issued })
    // Context for "Ana invited you to Acme (editor)". All reads are tenant-scoped (RLS).
    // `roleKind` distinguishes a built-in role (localized) from a custom role that may also be called
    // "member". The inviter is a display name only, never an address or sub.
    const [settings] = await req.db.sql<{ display_name: string | null }[]>`SELECT display_name FROM tenant_settings LIMIT 1`
    const [customRole] = row.role_id
      ? await req.db.sql<{ name: string }[]>`SELECT name FROM roles WHERE id = ${row.role_id}`
      : []
    const [inviter] = row.operator_issued
      ? []
      : await req.db.sql<{ name: string | null }[]>`
          SELECT COALESCE(display_name_override, display_name) AS name FROM members WHERE sub = ${row.invited_by}`
    // Whether password acceptance needs a mailed code first (invite-address-proof.ts). If the code
    // cannot be delivered, password acceptance is unavailable, while IdP sign-in is unaffected.
    const { inviteAddressProofMode } = await import('../auth/invite-address-proof.js')
    const mode = doors.password ? inviteAddressProofMode({ email: row.email, operatorIssued: row.operator_issued }, await mailDeliverableFor(req)) : 'none'
    const password = doors.password && mode !== 'unavailable'
    return {
      email: row.email, password, passwordNeedsCode: password && mode === 'code', connections: doors.connections,
      workspace: settings?.display_name?.trim() || req.tenant.slug,
      role: customRole?.name ?? row.role,
      roleKind: customRole ? 'custom' : 'builtin',
      inviter: inviter?.name?.trim() || null,
    }
  })

  // Send the one-time code that proves the invited address (see invite-address-proof.ts).
  // 204 sent, 200 { required: false } when no code is needed, 429 hourly budget spent, 503 send failed.
  app.post<{ Body: { token?: string; language?: string; email?: string } }>('/auth/local/accept/code', { config: { public: true } }, async (req, reply) => {
    // This mails an inbox on request, so a cross-site form must not be able to trigger it.
    if (!loginMethodCeiling().has('local')) return problem(reply, 404, 'not_found', 'not found')
    if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
      return problem(reply, 403, 'cross_origin_refused', 'forbidden')
    }
    const token = (req.body?.token ?? '').trim()
    if (!token) return problem(reply, 404, 'not_found', 'invite not available')
    // Per-source limit. The per-invite budget lives in mintInviteAddressCode.
    const ipKey = `rl:local:accept-code:${req.tenant.id}:${req.ip}`
    if (await overLimit(app.valkey, ipKey, LOCAL_LOGIN_IP_MAX)) return problem(reply, 404, 'not_found', 'invite not available')
    await countFailure(app.valkey, ipKey, LOCAL_LOGIN_WINDOW_S)

    // A workspace invite link: the code goes to the address the joiner typed, if it is on the link's
    // domain list and the workspace can send mail.
    const { isInviteLinkToken, requestInviteLinkCode } = await import('../auth/invite-links.js')
    if (isInviteLinkToken(token)) {
      if (!(await mailDeliverableFor(req))) return problem(reply, 403, 'address_proof_unavailable', 'this workspace cannot send email, so the invite link cannot be used with a password; use single sign-on, or ask the administrator')
      const linkCode = await requestInviteLinkCode({ db: req.db, valkey: app.valkey }, req.tenant, token, req.body?.email)
      if (!linkCode.ok) {
        if (linkCode.reason === 'invalid_email') return problem(reply, 400, 'invalid_email', 'enter a valid email address')
        if (linkCode.reason === 'domain') return problem(reply, 403, 'invite_link_domain', 'this invite link only admits addresses at the domains the administrator listed')
        if (linkCode.reason === 'locked') return problem(reply, 403, 'code_locked', 'too many wrong codes for this address; ask an administrator for help')
        if (linkCode.reason === 'rate_limited') return tooManyRequests(reply, { code: 'code_rate_limited', retryAfterS: 3600, detail: 'too many codes were sent through this link in the last hour; try again later' })
        return problem(reply, 404, 'not_found', 'invite not available')
      }
      const linkLang = resolveMailLocale(typeof req.body?.language === 'string' ? req.body.language : null, await tenantMailLang(req.db))
      const linkAddress = await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug })
      try {
        const { resolveTenantEmailDriver } = await import('@wikistead/hooks')
        await resolveTenantEmailDriver({ tenantId: req.tenant.id, plan: req.tenant.plan, kind: 'invite' }, req.server.email).send({
          to: linkCode.email,
          ...inviteCodeMessage({ lang: linkLang, branding: await mailBranding(req.db, req.tenant.plan), baseUrl: linkAddress.url, slug: req.tenant.slug, code: linkCode.code }),
        })
      } catch (err) {
        req.log.warn({ err, tenantId: req.tenant.id }, 'invite link address code failed to send')
        return problem(reply, 503, 'code_send_failed', 'the code could not be sent; try again, or ask an administrator')
      }
      return reply.code(204).send()
    }
    const { requestInviteAddressCode } = await import('../auth/invites.js')
    const minted = await requestInviteAddressCode({ db: req.db, valkey: app.valkey }, req.tenant, token, await mailDeliverableFor(req))
    if (!minted.ok) {
      if (minted.reason === 'not_required') return reply.code(200).send({ required: false })
      if (minted.reason === 'mail_unavailable') return problem(reply, 403, 'address_proof_unavailable', 'this workspace cannot send email, so an invitation sent to an address cannot be accepted with a password; use single sign-on, or ask the administrator')
      if (minted.reason === 'locked') {
        return problem(reply, 403, 'code_locked', 'too many wrong codes for this invitation; ask whoever invited you to send it again')
      }
      if (minted.reason === 'rate_limited') {
        return tooManyRequests(reply, { code: 'code_rate_limited', retryAfterS: 3600, detail: 'too many codes were sent for this invitation in the last hour; try again later' })
      }
      return problem(reply, 404, 'not_found', 'invite not available')
    }
    // Use the page's language. The invitee has no member row, so fall back to the workspace default.
    const lang = resolveMailLocale(typeof req.body?.language === 'string' ? req.body.language : null, await tenantMailLang(req.db))
    const address = await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug })
    try {
      const { resolveTenantEmailDriver } = await import('@wikistead/hooks')
      await resolveTenantEmailDriver({ tenantId: req.tenant.id, plan: req.tenant.plan, kind: 'invite' }, req.server.email).send({
        to: minted.email,
        ...inviteCodeMessage({ lang, branding: await mailBranding(req.db, req.tenant.plan), baseUrl: address.url, slug: req.tenant.slug, code: minted.code }),
      })
    } catch (err) {
      // Unlike reset requests, report the failure: the token holder is waiting for this mail.
      // The provider's error text is not shown.
      req.log.warn({ err, tenantId: req.tenant.id }, 'invite address code failed to send')
      return problem(reply, 503, 'code_send_failed', 'the code could not be sent; try again, or ask whoever invited you')
    }
    return reply.code(204).send()
  })

  // Accept a password invite. Unauthenticated, and any dead or unusable token gets the same 404.
  app.post<{ Body: { token?: string; password?: string; displayName?: string; code?: string; email?: string } }>(
    '/auth/local/accept', { config: { public: true } }, async (req, reply) => {
      // A deployment that excludes `local` has no password endpoints at all (no exemptions).
      if (!loginMethodCeiling().has('local')) return problem(reply, 404, 'not_found', 'not found')
      if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
        return problem(reply, 403, 'cross_origin_refused', 'forbidden')
      }
      const token = (req.body?.token ?? '').trim()
      const password = req.body?.password ?? ''
      // Optional in the API, though the screen requires it.
      const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName : undefined
      // The one-time code mailed by /auth/local/accept/code, when this invite needs one.
      const code = typeof req.body?.code === 'string' ? req.body.code.slice(0, 32) : undefined
      if (!token) return problem(reply, 404, 'not_found', 'invite not available')
      // A policy failure gets its own error, which says nothing about the invite.
      if (!validatePasswordPolicy(password)) {
        return problem(reply, 400, 'weak_password', `password must be at least ${PASSWORD_MIN_LENGTH} characters`)
      }
      // Accepting creates a member, so rate-limit by source.
      if (await overLimit(app.valkey, `rl:local:accept:${req.tenant.id}:${req.ip}`, LOCAL_LOGIN_IP_MAX)) {
        return problem(reply, 404, 'not_found', 'invite not available')
      }
      await countFailure(app.valkey, `rl:local:accept:${req.tenant.id}:${req.ip}`, LOCAL_LOGIN_WINDOW_S)

      // Joining through a workspace invite link: the typed address, proven by the mailed code,
      // becomes the sign-in name.
      const { isInviteLinkToken, acceptLocalInviteLink } = await import('../auth/invite-links.js')
      if (isInviteLinkToken(token)) {
        let joined: Awaited<ReturnType<typeof acceptLocalInviteLink>>
        try {
          joined = await acceptLocalInviteLink(
            { db: req.db, fga: app.fga, log: req.log, valkey: app.valkey }, req.tenant,
            { token, email: req.body?.email, password, displayName, code },
          )
        } catch (e) {
          if ((e as { code?: string }).code === 'breached_password') return problem(reply, 400, 'breached_password', BREACHED_DETAIL)
          // Links never buy seats, so a full workspace is reported as full.
          if ((e as { code?: string }).code === 'seat_limit') return problem(reply, 402, 'seat_limit', 'seat limit reached')
          throw e
        }
        if (!joined.ok) {
          if (joined.reason === 'verification_required') return problem(reply, 403, 'address_verification_required', 'enter the code sent to your address')
          if (joined.reason === 'invalid_code') return problem(reply, 400, 'invalid_code', 'that code is not valid; check it, or send a new one')
          if (joined.reason === 'code_locked') return problem(reply, 403, 'code_locked', 'too many wrong codes for this address; ask an administrator for help')
          if (joined.reason === 'invalid_email') return problem(reply, 400, 'invalid_email', 'enter a valid email address')
          if (joined.reason === 'domain') return problem(reply, 403, 'invite_link_domain', 'this invite link only admits addresses at the domains the administrator listed')
          // They proved the mailbox, so it is safe to say the account already exists.
          if (joined.reason === 'identifier_taken') return problem(reply, 409, 'identifier_taken', 'this address already has an account in this workspace; sign in instead')
          return problem(reply, 404, 'not_found', 'invite not available')
        }
        // Approval required: a request was filed and no account exists yet.
        if (joined.pending) return reply.code(202).send({ pending: true })
        const linkSid = await establishMemberSession(
          { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
          req.tenant, { sub: joined.sub },
          { localIdentity: true, door: 'local', device: coarseDevice(req.headers['user-agent']) },
        )
        reply.setCookie(SESSION_COOKIE, linkSid, sessionCookieOptions(req))
        return reply.code(201).send({ ok: true })
      }
      const { acceptLocalInvite } = await import('../auth/invites.js')
      let outcome: Awaited<ReturnType<typeof acceptLocalInvite>>
      try {
        outcome = await acceptLocalInvite(
          { db: req.db, fga: app.fga, log: req.log, valkey: app.valkey }, req.tenant, token, password, displayName,
          { code, mailDeliverable: await mailDeliverableFor(req) },
        )
      } catch (e) {
        if ((e as { code?: string }).code === 'breached_password') return problem(reply, 400, 'breached_password', BREACHED_DETAIL)
        if ((e as { code?: string }).code === 'seat_limit') return problem(reply, 402, 'seat_limit', 'seat limit reached')
        // Buying the needed seat failed, as opposed to no room at all.
        if ((e as { code?: string }).code === 'seat_purchase_failed') {
          return problem(reply, 402, 'seat_purchase_failed', 'could not add a seat for this member')
        }
        throw e
      }
      if (!outcome.ok) {
        // A valid token whose address is not proven yet. Nothing was written.
        if (outcome.reason === 'verification_required') {
          return problem(reply, 403, 'address_verification_required', 'enter the code sent to the invited address')
        }
        if (outcome.reason === 'mail_unavailable') return problem(reply, 403, 'address_proof_unavailable', 'this workspace cannot send email, so an invitation sent to an address cannot be accepted with a password; use single sign-on, or ask the administrator')
        // NIST SP 800-63B §5.2.2: the code failure budget is spent, and only a reissued invite works again.
        if (outcome.reason === 'code_locked') {
          return problem(reply, 403, 'code_locked', 'too many wrong codes for this invitation; ask whoever invited you to send it again')
        }
        if (outcome.reason === 'invalid_code') {
          return problem(reply, 400, 'invalid_code', 'that code is not valid; check it, or send a new one')
        }
        return problem(reply, 404, 'not_found', 'invite not available')
      }

      const sid = await establishMemberSession(
        { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
        req.tenant,
        { sub: outcome.sub },
        // An operator-issued (break-glass) invite is exempt from both the SSO stance and the
        // second-factor requirement. Others are plain `local`: no factor was presented.
        { localIdentity: true, door: outcome.operatorIssued ? 'operator' : 'local', device: coarseDevice(req.headers['user-agent']) },
      )
      reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
      return reply.code(201).send({ ok: true })
    },
  )

  // Request a reset link. Always 204, whether or not the address has a password account, so this
  // cannot be used to enumerate accounts. Rate-limited per address (mail bombing) and per source.
  app.post<{ Body: { identifier?: string } }>('/auth/local/reset-request', { config: { public: true } }, async (req, reply) => {
      // A deployment that excludes `local` has no password endpoints at all (no exemptions).
      if (!loginMethodCeiling().has('local')) return problem(reply, 404, 'not_found', 'not found')

    if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
      return problem(reply, 403, 'cross_origin_refused', 'forbidden')
    }
    const identifier = (req.body?.identifier ?? '').trim().toLowerCase()
    const silence = () => reply.code(204).send()
    // Bounded here too: this identifier also becomes a Valkey key.
    if (!identifier || identifier.length > MAX_IDENTIFIER_LEN) return silence()

    const addrKey = `rl:local:reset:addr:${req.tenant.id}:${identifier}`
    const ipKey = `rl:local:reset:ip:${req.tenant.id}:${req.ip}`
    if (await overLimit(app.valkey, addrKey, RESET_REQ_ADDR_MAX)) return silence()
    if (await overLimit(app.valkey, ipKey, LOCAL_LOGIN_IP_MAX)) return silence()
    await countFailure(app.valkey, addrKey, LOCAL_LOGIN_WINDOW_S)
    await countFailure(app.valkey, ipKey, LOCAL_LOGIN_WINDOW_S)

    // Loaded for every request before the lookup, so the work does not show in the timing.
    const branding = await mailBranding(req.db, req.tenant.plan)
    const { mintPasswordReset } = await import('../auth/password-reset.js')
    const minted = await mintPasswordReset(req.db, req.tenant, identifier)
    if (!minted) return silence()

    // Build the link from the configured address, never the Host header: a spoofed Host would
    // redirect the reset link. With no address configured, log the reason and return the same 204.
    const address = await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug })
    if (!address.url) {
      req.log.warn({ tenantId: req.tenant.id, ranOut: address.ranOut }, `password reset: ${noAddressReason(address)}`)
      return silence()
    }

    // Resolved here because the detached send below outlives req.db.
    const memberRow = await req.db.sql<[{ locale: string | null; ui_locale: string | null }?]>`SELECT locale, ui_locale FROM members WHERE sub = ${minted.memberSub} LIMIT 1`
    const lang = resolveMailLocale(memberRow[0]?.locale ?? null, await tenantMailLang(req.db), memberRow[0]?.ui_locale ?? null)

    // Sent directly: the notification outbox stores only a pointer with no body, so it cannot carry the link.
    const mail = resetMessage({ lang, branding, baseUrl: address.url, url: `${address.url}/reset-password?token=${minted.token}` })
    // Not awaited: waiting on the send would make responses for existing addresses measurably slower.
    void (async () => {
      const { resolveTenantEmailDriver } = await import('@wikistead/hooks')
      await resolveTenantEmailDriver({ tenantId: req.tenant.id, plan: req.tenant.plan, kind: 'reset' }, req.server.email).send({
        to: minted.email,
        ...mail,
      })
    })().catch(async (err) => {
      // A suppressed address: mark the member as undeliverable. The mark opens its own transaction
      // because this closure outlives req.db.
      if (isEmailSuppressedError(err)) {
        await markMemberUndeliverable(req.server.valkey, req.tenant.id, minted.memberSub).catch((e: unknown) => req.log.warn({ err: e }, 'reset undeliverable mark failed'))
        return
      }
      req.log.warn({ err }, 'password reset email failed to send')
    })
    // The member is the target of this action, since anyone can request a reset for any address.
    await req.db.tx((tx) => auditIfEntitled(tx, req.tenant, {
      actor: 'anonymous', action: 'member.password_reset_requested', target: `member:${minted.memberSub}`,
    })).catch((err: unknown) => req.log.warn({ err }, 'reset-request audit failed'))
    emit({ type: 'member.password_reset_requested', tenantId: req.tenant.id, targetSub: minted.memberSub })
    return silence()
  })

  // Complete a reset. A dead link and a tenant without passwords get the same 404.
  app.post<{ Body: { token?: string; password?: string } }>('/auth/local/reset', { config: { public: true } }, async (req, reply) => {
      // A deployment that excludes `local` has no password endpoints at all (no exemptions).
      if (!loginMethodCeiling().has('local')) return problem(reply, 404, 'not_found', 'not found')

    if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
      return problem(reply, 403, 'cross_origin_refused', 'forbidden')
    }
    const token = (req.body?.token ?? '').trim()
    const password = req.body?.password ?? ''
    if (!token) return problem(reply, 404, 'not_found', 'link not available')
    if (!validatePasswordPolicy(password)) {
      return problem(reply, 400, 'weak_password', `password must be at least ${PASSWORD_MIN_LENGTH} characters`)
    }
    if (await overLimit(app.valkey, `rl:local:reset:use:${req.tenant.id}:${req.ip}`, LOCAL_LOGIN_IP_MAX)) {
      return problem(reply, 404, 'not_found', 'link not available')
    }
    await countFailure(app.valkey, `rl:local:reset:use:${req.tenant.id}:${req.ip}`, LOCAL_LOGIN_WINDOW_S)

    const { completePasswordReset } = await import('../auth/password-reset.js')
    let done: Awaited<ReturnType<typeof completePasswordReset>>
    try {
      done = await completePasswordReset(req.db, req.tenant, token, password, { send: true, device: coarseDevice(req.headers['user-agent']) })
    } catch (e) {
      if ((e as { code?: string }).code === 'breached_password') return problem(reply, 400, 'breached_password', BREACHED_DETAIL)
      throw e
    }
    if (!done) return problem(reply, 404, 'not_found', 'link not available')

    // Revoke every session, including any an attacker holds.
    await destroyMemberSessions(app.valkey, req.tenant.id, done.memberSub)
    // A reset also clears the consecutive-failure cap (NIST SP 800-63B-4 §3.2.2). The identifier comes
    // from the rewritten credential, never the request body, so nobody can clear another member's count.
    const [cred] = await req.db.sql<{ identifier: string }[]>`
      SELECT identifier FROM local_credentials WHERE member_sub = ${done.memberSub}`
    if (cred) {
      await app.valkey.del(...signinAccountKeys(localSigninNs(req.tenant.id), cred.identifier)).catch(() => {})
    }
    emit({ type: 'member.password_reset_completed', tenantId: req.tenant.id, targetSub: done.memberSub })
    return reply.code(204).send()
  })

  // Change your own password. Requires the current one, since a live session alone may be a borrowed
  // laptop or stolen cookie. Local members only: OIDC members have no credential to change.
  app.post<{ Body: { currentPassword?: string; newPassword?: string } }>('/auth/local/password', async (req, reply) => {
      // A deployment that excludes `local` has no password endpoints at all (no exemptions).
      if (!loginMethodCeiling().has('local')) return problem(reply, 404, 'not_found', 'not found')

    const [row] = await req.db.sql<{ password_hash: string }[]>`
      SELECT password_hash FROM local_credentials WHERE member_sub = ${req.user.sub}`
    // 404, so the route does not confirm how this member signs in.
    if (!row || !(await localLoginEnabled(req.db))) return problem(reply, 404, 'not_found', 'not available')

    const current = req.body?.currentPassword ?? ''
    const next = req.body?.newPassword ?? ''
    if (!validatePasswordPolicy(next)) {
      return problem(reply, 400, 'weak_password', `password must be at least ${PASSWORD_MIN_LENGTH} characters`)
    }
    if ((await checkPasswordBlocklist(next, { log: req.log })) !== 'ok') {
      return problem(reply, 400, 'breached_password', BREACHED_DETAIL)
    }
    // Rate-limited: a borrowed session could otherwise guess the current password, at a KDF per try.
    const guessKey = `rl:local:change:${req.tenant.id}:${req.user.sub}`
    if (await overLimit(app.valkey, guessKey, LOCAL_LOGIN_ID_MAX)) return tooManyRequests(reply, { retryAfterS: LOCAL_LOGIN_WINDOW_S, detail: 'too many attempts' })
    if (!(await verifyPassword(current, row.password_hash))) {
      await countFailure(app.valkey, guessKey, LOCAL_LOGIN_WINDOW_S)
      emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'local', reason: 'invalid credentials' })
      return problem(reply, 403, 'invalid_credentials', 'invalid credentials')
    }
    await app.valkey.del(guessKey).catch(() => {})

    const hash = await hashPassword(next)
    // UPDATE, never upsert, so no password is created for an account that never had one. The audit
    // shares the transaction so a change is never committed without its audit entry.
    await req.db.tx(async (tx) => {
      await tx`UPDATE local_credentials SET password_hash = ${hash}, updated_at = now() WHERE member_sub = ${req.user.sub}`
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'member.password_changed', target: `member:${req.user.sub}`,
      })
      // Notify the member in the same transaction, under a savepoint so a failed notice does not
      // roll back the change.
      await noticeSecurityChange(tx, {
        tenantId: req.tenant.id, memberSub: req.user.sub, class: PASSWORD_CHANGED_CLASS, device: coarseDevice(req.headers['user-agent']),
      }, (err, msg) => req.log.warn({ err }, msg))
    })
    // Revoke every other session so the change actually evicts anyone else.
    await destroyMemberSessions(app.valkey, req.tenant.id, req.user.sub, req.cookies?.[SESSION_COOKIE])
    emit({ type: 'member.password_changed', tenantId: req.tenant.id, targetSub: req.user.sub })
    return reply.code(204).send()
  })

  // Password sign-in. Public: the tenant comes from the Host.
  app.post<{ Body: { identifier?: string; password?: string; returnTo?: string } }>(
    '/auth/local/login', { config: { public: true } }, async (req, reply) => {
      // A deployment that excludes `local` has no password endpoints at all (no exemptions).
      if (!loginMethodCeiling().has('local')) return problem(reply, 404, 'not_found', 'not found')
      const deny = () => problemFromLegacy(reply, 401, 'invalid credentials')
      if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
        // Not a credential failure: nothing is counted and no event fires.
        return problem(reply, 403, 'cross_origin_refused', 'forbidden')
      }
      const identifier = (req.body?.identifier ?? '').trim().toLowerCase()
      const password = req.body?.password ?? ''
      // The identifier ends up in a Valkey key and an event payload, so bound its length.
      if (!identifier || identifier.length > MAX_IDENTIFIER_LEN || !password) return deny()

      // `req.ip` honours TRUST_PROXY, so an untrusted peer cannot spoof its source bucket.
      const limits = localSigninLimits()
      const keys = signinThrottleKeys(localSigninNs(req.tenant.id), identifier, req.ip)

      // Throttle before the KDF. Returning early is safe because counters exist per address whether
      // or not an account does, and it keeps unauthenticated callers from starving the libuv pool
      // (scrypt takes ~60ms on a pool of four threads).
      const pre = await precheckSignin(app.valkey, keys, limits)
      if (pre.verdict === 'wait') {
        return tooManyRequests(reply, { retryAfterS: pre.retryAfterS, detail: 'too many attempts' })
      }
      // NIST SP 800-63B-4 §3.2.2 cap for sources that never signed in to this address. Refused only
      // after the same KDF as a wrong password, so the credential is still read when capped.
      const capped = pre.capped

      const enabled = await localLoginEnabled(req.db)
      // Under an enforced SSO stance only exempt members pass. The exemption is read in the same query
      // as the credential, because a follow-up query only for existing rows would leak timing.
      const { resolveSsoStance } = await import('../auth/sso-stance.js')
      const stance = await resolveSsoStance(req.db, req.tenant)
      const [row] = enabled
        ? stance.biting
          ? await req.db.sql<{ member_sub: string; password_hash: string; exempt: boolean }[]>`
              SELECT lc.member_sub, lc.password_hash, (se.member_sub IS NOT NULL) AS exempt
              FROM local_credentials lc LEFT JOIN sso_exemptions se ON se.member_sub = lc.member_sub
              WHERE lc.identifier = ${identifier}`
          : await req.db.sql<{ member_sub: string; password_hash: string; exempt?: boolean }[]>`
              SELECT member_sub, password_hash FROM local_credentials WHERE identifier = ${identifier}`
        : []
      // An unknown identifier (or local login switched off) verifies against a real hash nobody holds.
      const stored = row?.password_hash ?? (await dummyHash())
      const ok = await verifyPassword(password, stored)
      // Folded into the generic failure, so callers cannot learn who is exempt.
      const stanceBlocked = stance.biting && row?.exempt !== true

      if (capped || !enabled || !row || !ok || stanceBlocked) {
        // A correct password at the cap clears nothing and still counts as a failure here.
        const { reachedCap } = await recordSigninFailure(app.valkey, keys, limits)
        if (reachedCap) {
          // Does not block sources the holder has signed in from before. A password reset lifts it.
          emit({ type: 'member.locked', tenantId: req.tenant.id, identifier })
        }
        // Coarse reason only, so webhooks cannot distinguish unknown accounts from wrong passwords.
        emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'local', reason: 'invalid credentials' })
        return deny()
      }

      // Opportunistic upgrade: the only moment the plaintext is in hand.
      if (needsRehash(stored)) {
        const fresh = await hashPassword(password)
        await req.db.sql`UPDATE local_credentials SET password_hash = ${fresh}, updated_at = now() WHERE member_sub = ${row.member_sub}`
          .catch((err: unknown) => console.error('[auth:local] re-hash failed (login still succeeds)', err))
      }

      // Second factor is checked before a session exists: if it were enforced only on a session, an
      // un-enrolled member could never reach settings to enrol. A correct password yields a short-lived
      // factor session instead. Federated sign-in does not pass through here.
      const factorStance = await secondFactorStance(req.db)
      if (factorStance !== 'off') {
        // "Enrolled" means holding a factor of an accepted kind that works on this host. Counting any
        // factor would leave, say, a TOTP-only member under a passkey policy unable to sign in or enrol.
        const kinds = await presentableKinds(req.db, row.member_sub, req.headers.host)
        const usable = kinds.filter((k) => acceptedKinds(factorStance).includes(k))
        const enrolled = usable.length > 0
        const fsid = await createFactorSession(app.valkey, {
          tenantId: req.tenant.id, sub: row.member_sub, enrolled,
        })
        // The password was correct, so clear the failure counters.
        await recordSigninSuccess(app.valkey, keys, limits)
        reply.setCookie(FACTOR_COOKIE, fsid, factorCookieOptions(req))
        // The screen has no session yet, so the kinds are sent now: what the member can present
        // (`required`) or what the policy lets them enrol (`enrolment-required`). Revealing this is
        // fine because the caller has already proved the password.
        return {
          ok: false,
          factor: enrolled ? 'required' : 'enrolment-required' as const,
          kinds: enrolled ? usable : acceptedKinds(factorStance),
          // Whether a recovery code can be used. Only relevant when a factor is already enrolled.
          ...(enrolled ? { recovery: await recoveryCodesUsable(req.db, row.member_sub) } : {}),
        }
      }

      let sid: string
      try {
        sid = await establishMemberSession(
          { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
          req.tenant,
          { sub: row.member_sub },
          // Recorded as `local` since no factor was presented. `localIdentity` marks the subject as
          // internal, disables auto-enrolment and skips profile updates from claims.
        { localIdentity: true, door: 'local', device: coarseDevice(req.headers['user-agent']) },
        )
      } catch (err) {
        // Refusals (deactivated, no longer a member, seat cap) become the same 401 as a wrong password,
        // so a correct password for a frozen account is not revealed.
        const status = (err as { statusCode?: number }).statusCode
        if (status !== 403 && status !== 402) {
          // Dependency failures (Valkey, FGA, DB) surface as 500 so outages are visible. This lets a
          // correct password be distinguished during an outage, which an attacker cannot induce.
          req.log.error({ err, method: 'local' }, 'local login could not complete — dependency failure')
          throw err
        }
        // Only 403 counts as a failure. 402 is the tenant's seat cap, which this person did not cause.
        req.log.info({ err, method: 'local', status }, 'local login refused after a valid credential')
        if (status === 403) await recordSigninFailure(app.valkey, keys, limits)
        emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'local', reason: 'invalid credentials' })
        return deny()
      }
      // Clear counters only once a session exists. This source is now exempt from the cap for this address.
      await recordSigninSuccess(app.valkey, keys, limits)
      reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
      return { ok: true, returnTo: safeReturnTo(req.body?.returnTo) }
    },
  )

  // Present a second factor to turn the factor session into a real session. The member is identified
  // only by the factor cookie, and the body never names a subject.
  app.post<{ Body: { code?: string; passkey?: unknown; returnTo?: string } }>('/auth/local/factor', { config: { public: true } }, async (req, reply) => {
    if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
      return problem(reply, 403, 'cross_origin_refused', 'cross-origin sign-in refused')
    }
    const fsid = req.cookies?.[FACTOR_COOKIE]
    const pending = await readFactorSession(app.valkey, fsid)
    if (!pending || pending.tenantId !== req.tenant.id) {
      // Expired, never issued, or for another tenant: one response for all three.
      return problem(reply, 401, 'factor_session_expired', 'sign in again')
    }
    // Rate-limited, otherwise a six-digit code could be retried without bound.
    const ipKey = `authlocal:ip:${req.ip}`
    const idKey = `authlocal:id:${pending.sub}`
    if (await overLimit(app.valkey, idKey, LOCAL_LOGIN_ID_MAX) || await overLimit(app.valkey, ipKey, LOCAL_LOGIN_IP_MAX)) {
      return tooManyRequests(reply, { code: 'locked', retryAfterS: LOCAL_LOGIN_LOCK_S, detail: 'too many attempts — try again later' })
    }

    // Checked once above both branches so neither the passkey nor the code path can skip it.
    const accepted = acceptedKinds(await secondFactorStance(req.db))
    const refuseKind = (kind: FactorKind) =>
      problem(reply, 409, 'factor_kind_not_accepted', kind === 'passkey'
          ? 'this workspace asks for a code from an authenticator app'
          : 'this workspace asks for a passkey')

    // A passkey is handled by the same route. The session is `local+factor` either way, and the factor
    // kind is recorded on the factor row.
    if (req.body?.passkey) {
      if (!accepted.includes('passkey')) return refuseKind('passkey')
      const proved = await verifyPasskeyAssertion(
        { db: req.db, valkey: app.valkey },
        { memberSub: pending.sub, host: req.headers.host, receiptSid: fsid!, response: req.body.passkey as never },
      )
      if (!proved) {
        await countFailure(app.valkey, idKey, LOCAL_LOGIN_WINDOW_S)
        await countFailure(app.valkey, ipKey, LOCAL_LOGIN_WINDOW_S)
        emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'local', reason: 'invalid credentials' })
        return problem(reply, 401, 'passkey_invalid', 'that key did not work')
      }
      const sid = await establishMemberSession(
        { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
        req.tenant, { sub: pending.sub }, { localIdentity: true, door: 'local+factor', device: coarseDevice(req.headers['user-agent']) },
      )
      await destroyFactorSession(app.valkey, fsid)
      reply.clearCookie(FACTOR_COOKIE, { path: '/api' })
      await app.valkey.del(idKey).catch(() => {})
      await markFactorUsed(req.db, proved.factorId)
      reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
      emit({ type: 'auth.success', tenantId: req.tenant.id, actorId: pending.sub, method: 'local' })
      return { ok: true, returnTo: safeReturnTo(req.body?.returnTo) }
    }

    if (!accepted.includes('totp')) return refuseKind('totp')
    const code = typeof req.body?.code === 'string' ? req.body.code : ''
    // Uses the shared presentableHere rule. The host check is a no-op for TOTP.
    const rows = await req.db.sql<{ id: string }[]>`
      SELECT f.id FROM member_factors f
      WHERE f.member_sub = ${pending.sub} AND f.kind = 'totp' AND ${presentableHere(req.db, req.headers.host)}`
    let matched: { id: string; counter: number } | null = null
    for (const r of rows) {
      const secret = await totpSecretFor(req.db, r.id)
      const counter = secret ? verifyTotp(secret, code, Date.now()) : null
      // Try every factor, since stopping early would reveal through timing which one matched.
      if (counter !== null && !matched) matched = { id: r.id, counter }
    }
    if (!matched) {
      await countFailure(app.valkey, idKey, LOCAL_LOGIN_WINDOW_S)
      await countFailure(app.valkey, ipKey, LOCAL_LOGIN_WINDOW_S)
      emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'local', reason: 'invalid credentials' })
      return problem(reply, 401, 'factor_code_invalid', 'that code did not match')
    }
    // Spend the time step before creating the session, so a code cannot be replayed within its window.
    if (!(await spendTotpCounter(req.db, matched.id, matched.counter))) {
      await countFailure(app.valkey, idKey, LOCAL_LOGIN_WINDOW_S)
      return problem(reply, 401, 'factor_code_replayed', 'that code has already been used')
    }

    const sid = await establishMemberSession(
      { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
      req.tenant,
      { sub: pending.sub },
      { localIdentity: true, door: 'local+factor', device: coarseDevice(req.headers['user-agent']) },
    )
    await destroyFactorSession(app.valkey, fsid)
    reply.clearCookie(FACTOR_COOKIE, { path: '/api' })
    await app.valkey.del(idKey).catch(() => {})
    await markFactorUsed(req.db, matched.id)
    reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
    emit({ type: 'auth.success', tenantId: req.tenant.id, actorId: pending.sub, method: 'local' })
    return { ok: true, returnTo: safeReturnTo(req.body?.returnTo) }
  })

  /**
   * Use a recovery code in place of the second factor for this sign-in. Bound to the factor cookie
   * like the route above. Only the spent code is consumed, and factors and other sessions are untouched
   * (a full reset is `POST /me/factors/reset`). `spendRecoveryCode` returns one failure value for
   * every refusal, so they cannot be told apart.
   */
  app.post<{ Body: { code?: string; returnTo?: string } }>('/auth/local/factor/recovery', { config: { public: true } }, async (req, reply) => {
    if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
      return problem(reply, 403, 'cross_origin_refused', 'cross-origin sign-in refused')
    }
    const fsid = req.cookies?.[FACTOR_COOKIE]
    const pending = await readFactorSession(app.valkey, fsid)
    if (!pending || pending.tenantId !== req.tenant.id) {
      return problem(reply, 401, 'factor_session_expired', 'sign in again')
    }
    // Same limiter as the factor route. Codes are too long to guess, and this bounds repeated attempts.
    const ipKey = `authlocal:ip:${req.ip}`
    const idKey = `authlocal:id:${pending.sub}`
    if (await overLimit(app.valkey, idKey, LOCAL_LOGIN_ID_MAX) || await overLimit(app.valkey, ipKey, LOCAL_LOGIN_IP_MAX)) {
      return tooManyRequests(reply, { code: 'locked', retryAfterS: LOCAL_LOGIN_LOCK_S, detail: 'too many attempts — try again later' })
    }

    // Not gated on accepted kinds: a recovery code is the way back when no factor can be presented.
    const outcome = await spendRecoveryCode(req.db, {
      memberSub: pending.sub,
      code: typeof req.body?.code === 'string' ? req.body.code : '',
      // Audited in the spending transaction, so use and audit entry commit together.
      inTx: async (tx) => {
        await auditIfEntitled(tx as never, req.tenant, {
          actor: `user:${pending.sub}`, action: 'member.recovery_code_used', target: `member:${pending.sub}`,
        })
      },
    })
    if (!outcome.ok) {
      await countFailure(app.valkey, idKey, LOCAL_LOGIN_WINDOW_S)
      await countFailure(app.valkey, ipKey, LOCAL_LOGIN_WINDOW_S)
      emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'local', reason: 'invalid credentials' })
      return problem(reply, 401, 'recovery_code_invalid', 'that code did not match')
    }

    // Other sessions are kept. Notify the member, in case someone else used the code.
    await enqueueEmailOutbox([{ tenantId: req.tenant.id, memberSub: pending.sub, class: RECOVERY_USED_CLASS, deviceLabel: coarseDevice(req.headers['user-agent']) }])
      .catch((err: unknown) => req.log.warn({ err }, 'recovery-code use notice could not be queued'))

    const sid = await establishMemberSession(
      { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
      req.tenant,
      { sub: pending.sub },
      { localIdentity: true, door: 'local+factor', device: coarseDevice(req.headers['user-agent']) },
    )
    await destroyFactorSession(app.valkey, fsid)
    reply.clearCookie(FACTOR_COOKIE, { path: '/api' })
    await app.valkey.del(idKey).catch(() => {})
    reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
    emit({
      type: 'member.recovery_code_used', tenantId: req.tenant.id, actorId: pending.sub,
      targetSub: pending.sub, remaining: outcome.remaining,
    })
    emit({ type: 'auth.success', tenantId: req.tenant.id, actorId: pending.sub, method: 'local' })
    // `recoveryReplacement` replaces the spent code (NIST SP 800-63B-4 §4.2.1.1). This response is the
    // only place its plaintext appears, so it must not be cached.
    reply.header('cache-control', 'no-store')
    return {
      ok: true, returnTo: safeReturnTo(req.body?.returnTo),
      recoveryRemaining: outcome.remaining, recoveryLow: outcome.remaining <= RECOVERY_LOW_THRESHOLD,
      recoveryReplacement: outcome.replacement,
    }
  })

  /**
   * Passkey assertion options for a pending factor session. POST because it stores a challenge,
   * which a cacheable GET could hand to another caller.
   */
  app.post('/auth/local/factor/passkey/options', { config: { public: true } }, async (req, reply) => {
    const held = await receipt(req as never)
    if (!held) return problem(reply, 401, 'factor_session_expired', 'sign in again')
    // Do not issue a challenge the policy would refuse.
    if (!acceptedKinds(await secondFactorStance(req.db)).includes('passkey')) {
      return problem(reply, 409, 'factor_kind_not_accepted', 'this workspace asks for a code from an authenticator app')
    }
    const options = await passkeyAuthenticationOptions(
      { db: req.db, valkey: app.valkey },
      { memberSub: held.pending.sub, host: req.headers.host, receiptSid: held.sid! },
    )
    return reply.code(200).send({ options })
  })

  // Enrolment during sign-in. When a second factor is required, an un-enrolled member has no session
  // and cannot reach settings, so these routes accept the factor cookie instead. They are kept separate
  // from `/me/factors` so that route only ever accepts a full session.
  const receipt = async (req: { cookies?: Record<string, string>; tenant: { id: string } }) => {
    const sid = req.cookies?.[FACTOR_COOKIE]
    const pending = await readFactorSession(app.valkey, sid)
    return pending && pending.tenantId === req.tenant.id ? { sid, pending } : null
  }

  app.post('/auth/local/factor/enrol', { config: { public: true } }, async (req, reply) => {
    const held = await receipt(req as never)
    if (!held) return problem(reply, 401, 'factor_session_expired', 'sign in again')
    // Only for members with no usable factor. Otherwise a password alone could add an authenticator
    // without re-authentication.
    if (held.pending.enrolled) {
      return problem(reply, 409, 'factor_required', 'present your existing factor first')
    }
    if (!acceptedKinds(await secondFactorStance(req.db)).includes('totp')) {
      // This route enrols TOTP. Passkeys use the route below.
      return problem(reply, 409, 'factor_kind_not_accepted', 'this workspace asks for a passkey — use the key option instead.')
    }
    const refused = await guardEnrolment(req.db, held.pending.sub)
    if (refused) return refused(reply)
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(req.db, {
      tenantId: req.tenant.id, memberSub: held.pending.sub, secret,
    })
    const [row] = await req.db.sql<[{ email: string | null }?]>`
      SELECT email FROM members WHERE sub = ${held.pending.sub}`
    return reply.code(201).send({
      factorId, secret,
      uri: totpUri({ secret, account: row?.email || held.pending.sub, issuer: productName() }),
    })
  })

  /**
   * Shared checks for enrolment starts, matching `/me/factors/*`: rate limit, discard abandoned
   * pending rows, and enforce the per-member factor cap.
   */
  const guardEnrolment = async (
    db: TenantDb, sub: string,
  ): Promise<((reply: FastifyReply) => FastifyReply) | null> => {
    const idKey = `authlocal:enrol:${sub}`
    if (await overLimit(app.valkey, idKey, LOCAL_LOGIN_ID_MAX)) {
      return (reply) => tooManyRequests(reply, { code: 'locked', retryAfterS: LOCAL_LOGIN_LOCK_S, detail: 'too many attempts — try again later' })
    }
    await countFailure(app.valkey, idKey, LOCAL_LOGIN_WINDOW_S)
    await discardPendingFactors(db, sub)
    const [n] = await db.sql<[{ n: number }?]>`
      SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${sub}`
    if ((n?.n ?? 0) >= MAX_FACTORS_PER_MEMBER) {
      return (reply) => problem(reply, 409, 'factor_limit_reached', `you already have ${MAX_FACTORS_PER_MEMBER} — remove one before adding another`)
    }
    return null
  }

  /**
   * Enrol a passkey during sign-in, so a passkey-only policy is satisfiable without a session.
   * Same calls as the settings panel, authorised by the factor cookie.
   */
  app.post<{ Body: { label?: string } }>('/auth/local/factor/enrol/passkey', { config: { public: true } }, async (req, reply) => {
    const held = await receipt(req as never)
    if (!held) return problem(reply, 401, 'factor_session_expired', 'sign in again')
    if (held.pending.enrolled) {
      return problem(reply, 409, 'factor_required', 'present your existing factor first')
    }
    if (!acceptedKinds(await secondFactorStance(req.db)).includes('passkey')) {
      return problem(reply, 409, 'factor_kind_not_accepted', 'this workspace asks for a code from an authenticator app.')
    }
    const refused = await guardEnrolment(req.db, held.pending.sub)
    if (refused) return refused(reply)

    const [row] = await req.db.sql<[{ email: string | null }?]>`
      SELECT email FROM members WHERE sub = ${held.pending.sub}`
    const options = await passkeyRegistrationOptions(
      { db: req.db, valkey: app.valkey },
      { tenantId: req.tenant.id, memberSub: held.pending.sub, memberName: row?.email || held.pending.sub, host: req.headers.host },
    )
    const { factorId } = await startPasskeyEnrolment(req.db, {
      tenantId: req.tenant.id, memberSub: held.pending.sub,
      label: typeof req.body?.label === 'string' ? req.body.label.slice(0, 100) : '',
    })
    return reply.code(201).send({ factorId, options })
  })

  app.post<{ Params: { id: string }; Body: { response?: unknown; returnTo?: string } }>(
    '/auth/local/factor/enrol/:id/passkey',
    { config: { public: true } },
    async (req, reply) => {
      const held = await receipt(req as never)
      if (!held) return problem(reply, 401, 'factor_session_expired', 'sign in again')
      const idKey = `authlocal:id:${held.pending.sub}`
      if (await overLimit(app.valkey, idKey, LOCAL_LOGIN_ID_MAX)) {
        return tooManyRequests(reply, { code: 'locked', retryAfterS: LOCAL_LOGIN_LOCK_S, detail: 'too many attempts — try again later' })
      }
      if (!acceptedKinds(await secondFactorStance(req.db)).includes('passkey')) {
        return problem(reply, 409, 'factor_kind_not_accepted', 'this workspace asks for a code from an authenticator app.')
      }
      const [own] = await req.db.sql<[{ id: string }?]>`
        SELECT id FROM member_factors
        WHERE id = ${req.params.id} AND member_sub = ${held.pending.sub} AND kind = 'passkey' AND confirmed_at IS NULL`
      if (!own) return problem(reply, 404, 'factor_not_pending', 'no pending enrolment')

      const verified = await verifyPasskeyRegistration(
        { valkey: app.valkey },
        { tenantId: req.tenant.id, memberSub: held.pending.sub, host: req.headers.host, response: req.body?.response as never },
      )
      if (!verified) {
        await countFailure(app.valkey, idKey, LOCAL_LOGIN_WINDOW_S)
        return problem(reply, 400, 'passkey_invalid', 'that key could not be registered')
      }
      await storePasskey(req.db, { tenantId: req.tenant.id, factorId: req.params.id, passkey: verified })
      if (!(await confirmFactor(req.db, req.params.id, { send: true, device: coarseDevice(req.headers['user-agent']) }))) {
        return problem(reply, 409, 'factor_not_pending', 'this enrolment is no longer pending')
      }
      await markFactorUsed(req.db, req.params.id)
      await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, {
        actor: `user:${held.pending.sub}`, action: 'member.factor_enrolled', target: `member:${held.pending.sub}`,
      })).catch((err: unknown) => req.log.warn({ err }, 'factor enrolment audit failed'))
      emit({ type: 'member.factor_enrolled', tenantId: req.tenant.id, actorId: held.pending.sub, targetSub: held.pending.sub })

      // Registration signed our challenge, which counts as presenting the factor.
      const sid = await establishMemberSession(
        { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
        req.tenant, { sub: held.pending.sub }, { localIdentity: true, door: 'local+factor', device: coarseDevice(req.headers['user-agent']) },
      )
      await destroyFactorSession(app.valkey, held.sid)
      reply.clearCookie(FACTOR_COOKIE, { path: '/api' })
      await app.valkey.del(idKey).catch(() => {})
      reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
      return { ok: true, returnTo: safeReturnTo(req.body?.returnTo) }
    },
  )

  app.post<{ Params: { id: string }; Body: { code?: string; returnTo?: string } }>(
    '/auth/local/factor/enrol/:id/confirm',
    { config: { public: true } },
    async (req, reply) => {
      const held = await receipt(req as never)
      if (!held) return problem(reply, 401, 'factor_session_expired', 'sign in again')
      const idKey = `authlocal:id:${held.pending.sub}`
      if (await overLimit(app.valkey, idKey, LOCAL_LOGIN_ID_MAX)) {
        return tooManyRequests(reply, { code: 'locked', retryAfterS: LOCAL_LOGIN_LOCK_S, detail: 'too many attempts — try again later' })
      }
      // Re-check the policy: a pending row can outlive a policy change.
      if (!acceptedKinds(await secondFactorStance(req.db)).includes('totp')) {
        return problem(reply, 409, 'factor_kind_not_accepted', 'this workspace asks for a passkey — use the key option instead.')
      }
      // Filter by kind so a passkey id is reported as not pending.
      const [own] = await req.db.sql<[{ id: string }?]>`
        SELECT id FROM member_factors
        WHERE id = ${req.params.id} AND member_sub = ${held.pending.sub} AND kind = 'totp' AND confirmed_at IS NULL`
      if (!own) return problem(reply, 404, 'factor_not_pending', 'no pending enrolment')

      const secret = await totpSecretFor(req.db, req.params.id)
      const counter = secret ? verifyTotp(secret, typeof req.body?.code === 'string' ? req.body.code : '', Date.now()) : null
      if (counter === null) {
        await countFailure(app.valkey, idKey, LOCAL_LOGIN_WINDOW_S)
        return problem(reply, 400, 'factor_code_invalid', 'that code did not match')
      }
      await spendTotpCounter(req.db, req.params.id, counter)
      if (!(await confirmFactor(req.db, req.params.id, { send: true, device: coarseDevice(req.headers['user-agent']) }))) {
        return problem(reply, 409, 'factor_not_pending', 'this enrolment is no longer pending')
      }
      await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, {
        actor: `user:${held.pending.sub}`, action: 'member.factor_enrolled', target: `member:${held.pending.sub}`,
      })).catch((err: unknown) => req.log.warn({ err }, 'factor enrolment audit failed'))
      emit({ type: 'member.factor_enrolled', tenantId: req.tenant.id, actorId: held.pending.sub, targetSub: held.pending.sub })

      // A valid code from the new factor counts as presenting it.
      const sid = await establishMemberSession(
        { db: req.db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
        req.tenant, { sub: held.pending.sub }, { localIdentity: true, door: 'local+factor', device: coarseDevice(req.headers['user-agent']) },
      )
      await destroyFactorSession(app.valkey, held.sid)
      reply.clearCookie(FACTOR_COOKIE, { path: '/api' })
      await app.valkey.del(idKey).catch(() => {})
      reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
      return { ok: true, returnTo: safeReturnTo(req.body?.returnTo) }
    },
  )
}
