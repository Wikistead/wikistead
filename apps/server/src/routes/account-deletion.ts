// Self-service account deletion with a thirty-day grace period.
//
//   GET    /me/deletion        state, dates, and whether a mailed link is the user's proof
//   POST   /me/deletion        schedule. Needs fresh reauthentication (password, TOTP or passkey), or a
//                              mailed-link token for members with none of those
//   POST   /me/deletion/link   mail that link to the address on record
//   DELETE /me/deletion        cancel ("Keep my account")
//
// The mailed link is only useful together with the user's session, so neither a stolen session nor a
// stolen mailbox is enough. Members with a stronger factor cannot use it. The routes only act on
// `req.user.sub` in the Host's workspace. Guests and API keys are refused.
import type { FastifyInstance } from 'fastify'
import { requireTenantAdmin } from '@wikistead/authz'
import { emit } from '@wikistead/events'
import { reauthenticated, locked, countFailure, FACTOR_VERIFY_LOCK_S } from './second-factor.js'
import { problem, tooManyRequests } from '../problem.js'
import { SESSION_COOKIE, destroyMemberSessions, clearSessionDeletionPending, tenantMailLang } from '../auth/session.js'
import {
  cancelAccountDeletion, deletionGuard, describeDeletion, readDeletionState, scheduleAccountDeletion,
} from '../auth/account-deletion.js'
import { forgetJournalEntriesFor } from '../auth/erasure-journal.js'
import { requestWorkspaceRemoval } from './workspace-removal.js'
import { accountDeletionCancelledHook } from '../auth/account-deletion-hooks.js'
import {
  EMAIL_PROOF_TTL_MIN, addressOnRecord, emailProofIsLive, holdsStrongerProof, mintEmailProof, spendEmailProof,
} from '../auth/email-proof.js'
import { resolveMailLocale } from '../locale.js'
import { mailBranding } from '../email/branding.js'
import { tenantBaseUrl, noAddressReason } from '../email/base-url.js'
import { tenantCanDeliverMail } from '../email/index.js'
import { accountDeletionLinkMessage } from '../email/account-deletion-link-message.js'
import { productName } from '../product-name.js'
import { markMemberUndeliverable } from '../email/undeliverable.js'
import { isEmailSuppressedError } from '@wikistead/hooks'

export const ACCOUNT_DELETION_PATH = '/me/deletion'
export const ACCOUNT_DELETION_LINK_PATH = '/me/deletion/link'
/** The query parameter the mailed link carries to Settings → Account (the web reads it and removes it from the URL). */
export const ACCOUNT_DELETION_LINK_PARAM = 'deletion_token'

/** How many links one person may ask for in one window: enough to retry a lost mail, too few to flood an inbox. */
const LINK_MAX = 3
const LINK_WINDOW_S = 15 * 60

/** Count one link request and return true when the window's budget is gone. Fails closed: no counter, no mail. */
async function overLinkBudget(valkey: FastifyInstance['valkey'], tenantId: string, sub: string): Promise<boolean> {
  const key = `rl:deletion-link:${tenantId}:${sub}`
  try {
    const n = await valkey.incr(key)
    if (n === 1) await valkey.expire(key, LINK_WINDOW_S)
    return n > LINK_MAX
  } catch (err) {
    console.error('[account-deletion] link counter unavailable — not mailing (fail closed)', err)
    return true
  }
}

export async function accountDeletionPlugin(app: FastifyInstance) {
  app.get(ACCOUNT_DELETION_PATH, async (req) => {
    const state = (await readDeletionState(req.db.sql, req.user.sub)) ?? describeDeletion(undefined)
    // True when the user has no password, TOTP or passkey but has an address. The UI then offers a mailed link.
    const proofByEmail = !(await holdsStrongerProof(req.db, req.user.sub)) && (await addressOnRecord(req.db.sql, req.user.sub)) !== null
    return { ...state, proofByEmail }
  })

  // Mail the one-time link to the address on record, never one from the request.
  app.post(ACCOUNT_DELETION_LINK_PATH, async (req, reply) => {
    const sub = req.user.sub
    if (await locked(app.valkey, req.tenant.id, sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    if (await holdsStrongerProof(req.db, sub)) {
      return problem(reply, 409, 'reauth_available', 'confirm with your password, your authenticator code or your passkey instead')
    }
    const current = await readDeletionState(req.db.sql, sub)
    if (!current) return problem(reply, 404, 'not_found', 'not found')
    if (current.scheduled) return problem(reply, 409, 'deletion_already_scheduled', 'your account is already scheduled for deletion')
    const email = await addressOnRecord(req.db.sql, sub)
    if (!email) return problem(reply, 409, 'no_email_on_record', 'there is no email address on your account to send a link to')

    const { resolveTenantEmailDriver } = await import('@wikistead/hooks')
    const driver = resolveTenantEmailDriver({ tenantId: req.tenant.id, plan: req.tenant.plan, kind: 'reset' }, req.server.email)
    // The link is built from the deployment's own declared address, never from the request's Host.
    const address = await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug })
    if (!tenantCanDeliverMail(req.tenant, req.server.email) || !address.url) {
      if (!address.url) req.log.warn({ tenantId: req.tenant.id }, `account deletion link: ${noAddressReason(address)}`)
      return problem(reply, 503, 'mail_unavailable', 'this workspace cannot send email right now')
    }
    if (await overLinkBudget(app.valkey, req.tenant.id, sub)) {
      return tooManyRequests(reply, { code: 'too_many_links', retryAfterS: LINK_WINDOW_S, detail: 'too many links asked for — try again later' })
    }

    const token = await mintEmailProof(req.db, req.tenant.id, sub, 'account_deletion')
    const [m] = await req.db.sql<[{ locale: string | null; ui_locale: string | null }?]>`SELECT locale, ui_locale FROM members WHERE sub = ${sub}`
    const lang = resolveMailLocale(m?.locale ?? null, await tenantMailLang(req.db), m?.ui_locale ?? null)
    const link = `${address.url}/settings/account?${ACCOUNT_DELETION_LINK_PARAM}=${encodeURIComponent(token)}`
    try {
      // Awaited, unlike password reset: the caller owns the address, so reporting a send failure leaks nothing.
      await driver.send({
        to: email,
        ...accountDeletionLinkMessage({ lang, branding: await mailBranding(req.db, req.tenant.plan), baseUrl: address.url, url: link, minutes: EMAIL_PROOF_TTL_MIN }),
      })
    } catch (err) {
      if (isEmailSuppressedError(err)) {
        await markMemberUndeliverable(app.valkey, req.tenant.id, sub).catch((e: unknown) => req.log.warn({ err: e }, 'deletion link undeliverable mark failed'))
      } else {
        req.log.warn({ err }, 'account deletion link failed to send')
      }
      return problem(reply, 503, 'mail_unavailable', 'the email could not be sent')
    }
    return reply.code(202).send({ sent: true, expiresInMinutes: EMAIL_PROOF_TTL_MIN })
  })

  app.post<{ Body: { password?: unknown; code?: unknown; passkey?: unknown; emailToken?: unknown; deleteWorkspace?: unknown; confirmSlug?: unknown } }>(
    ACCOUNT_DELETION_PATH,
    async (req, reply) => {
      const body = req.body ?? {}
      // Same lockout and reauthentication as other sensitive actions, so a stolen session cannot delete an account.
      if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
        return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
      }
      // The link only counts for members without a stronger factor (rechecked: setting a password since
      // closes it). It is checked here and spent below once the guards pass.
      const viaEmail = body.emailToken !== undefined
      const proven = viaEmail
        ? !(await holdsStrongerProof(req.db, req.user.sub))
          && await emailProofIsLive(req.db.sql, req.tenant.id, req.user.sub, 'account_deletion', body.emailToken)
        : await reauthenticated(app, req as never, body)
      if (!proven) {
        await countFailure(app.valkey, req.tenant.id, req.user.sub)
        return problem(reply, 401, 'reauth_required', 're-authenticate to delete your account')
      }
      const current = await readDeletionState(req.db.sql, req.user.sub)
      if (!current) return problem(reply, 404, 'not_found', 'not found')
      if (current.scheduled) return problem(reply, 409, 'deletion_already_scheduled', 'your account is already scheduled for deletion')

      const guard = await deletionGuard(req.db.sql, req.user.sub)
      if (guard === 'managed_by_directory') {
        return problem(reply, 409, 'managed_by_directory', "your membership is managed by your organisation's directory; ask your administrator to remove you")
      }
      if (guard === 'sole_admin') {
        return problem(reply, 409, 'sole_admin', 'you are the last administrator of this workspace and it has other members; make someone else an administrator first')
      }
      let removeWorkspace = false
      if (guard === 'sole_member') {
        if (body.deleteWorkspace !== true) {
          return problem(reply, 409, 'sole_member', 'you are the only member of this workspace; delete it together with your account')
        }
        // Workspace removal needs admin rights and the typed workspace name, as elsewhere.
        await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
        if (typeof body.confirmSlug !== 'string' || body.confirmSlug.trim() !== req.tenant.slug) {
          return problem(reply, 400, 'confirm_mismatch', 'type the workspace name to confirm')
        }
        removeWorkspace = true
      }

      // A single conditional UPDATE, so of two concurrent uses only one succeeds.
      if (viaEmail && !(await spendEmailProof(req.db.sql, req.tenant.id, req.user.sub, 'account_deletion', body.emailToken))) {
        await countFailure(app.valkey, req.tenant.id, req.user.sub)
        return problem(reply, 401, 'reauth_required', 're-authenticate to delete your account')
      }

      const scheduled = await scheduleAccountDeletion(req.db, req.tenant, req.user.sub)
      if (!scheduled) return problem(reply, 409, 'deletion_already_scheduled', 'your account is already scheduled for deletion')
      for (const keyId of scheduled.revokedKeyIds) emit({ type: 'api_key.revoked', tenantId: req.tenant.id, keyId, actorId: req.user.sub })
      if (removeWorkspace) {
        const removal = await requestWorkspaceRemoval(req.tenant, req.user.sub, req.log)
        if (!removal.ok) {
          // The account deletion still stands. The guard re-runs at hard delete and the user can retry.
          req.log.warn({ code: removal.code }, 'account deletion: the workspace removal was not scheduled')
        }
      }
      // End every session, including this one. The next sign-in shows the "Keep my account" screen.
      await destroyMemberSessions(app.valkey, req.tenant.id, req.user.sub)
      reply.clearCookie(SESSION_COOKIE, { path: '/' })
      return reply.code(202).send(scheduled.state)
    },
  )

  app.delete(ACCOUNT_DELETION_PATH, async (req, reply) => {
    const [member] = await req.db.sql<[{ id: string }?]>`SELECT id FROM members WHERE sub = ${req.user.sub}`
    if (!member || !(await cancelAccountDeletion(req.db, req.tenant, req.user.sub))) {
      return problem(reply, 409, 'deletion_not_scheduled', 'your account is not scheduled for deletion')
    }
    // No erasure journal entry may outlive a cancel. Best effort, and normally there is none.
    await forgetJournalEntriesFor(app.storageDriver, req.tenant.id, member.id).catch((err: unknown) =>
      req.log.warn({ err }, 'account deletion cancel: could not check the erasure journal'))
    const sid = req.cookies?.[SESSION_COOKIE]
    if (sid) await clearSessionDeletionPending(app.valkey, sid)
    // Propagate the cancel to the account's other workspaces, if a hook is registered. Failures there
    // are logged and do not undo this one.
    const onCancelled = accountDeletionCancelledHook()
    if (onCancelled) {
      await onCancelled(req.tenant, req.user.sub).catch((err: unknown) =>
        req.log.error({ err }, 'account deletion cancel: the other workspaces could not be updated'))
    }
    return reply.code(200).send(describeDeletion(undefined))
  })
}
