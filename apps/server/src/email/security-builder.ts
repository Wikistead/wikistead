// Security notices for recovery codes: "a set was generated" and "a code was used to sign in".
//
// Unlike mention mail:
//   - No unsubscribe. These are transactional security alerts (RFC 8058 covers bulk mail).
//   - No fold key. The outbox folds on the key alone, across tenants and members, and each event
//     deserves its own notice.
//   - No base URL required. The mail contains no link, so it still sends on a misconfigured install.
//   - No page or FGA check. The subject is the recipient's own account.
// Each notice has its own class because `email_outbox` rows carry no other payload to tell them apart.
import { renderNotice, type MailContext } from './layout.js'
import { formatNoticeTime } from './notice-time.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import type { Lang } from '../locale.js'
import {
  recoveryFooter, recoveryMintedBody, recoveryMintedSubject, recoveryUsedBody, recoveryUsedSubject,
  securityWhenLine, securityDeviceLine, securityChangeFooter, securityContactLine,
  passwordChangedSubject, passwordChangedBody, passwordResetSubject, passwordResetBody,
  passwordRemovedByAdminSubject, passwordRemovedByAdminBody,
  factorAddedSubject, factorAddedBody, factorRemovedSubject, factorRemovedBody,
  factorRemovedByAdminSubject, factorRemovedByAdminBody,
  emailChangedSubject, emailChangedBody, otherSessionsSignedOutSubject, otherSessionsSignedOutBody,
  appDisconnectedSubject, appDisconnectedBody,
  identityLinkedSubject, identityLinkedBody, identityUnlinkedSubject, identityUnlinkedBody,
  identityUnlinkedByAdminSubject, identityUnlinkedByAdminBody,
} from './catalog.js'
import {
  PASSWORD_CHANGED_CLASS, PASSWORD_RESET_CLASS, PASSWORD_REMOVED_BY_ADMIN_CLASS,
  FACTOR_ADDED_CLASS, FACTOR_REMOVED_CLASS, FACTOR_REMOVED_BY_ADMIN_CLASS,
  EMAIL_CHANGED_CLASS, OTHER_SESSIONS_SIGNED_OUT_CLASS, APP_DISCONNECTED_CLASS,
  IDENTITY_LINKED_CLASS, IDENTITY_UNLINKED_CLASS, IDENTITY_UNLINKED_BY_ADMIN_CLASS,
  type SecurityChangeClass,
} from './security-classes.js'
import { securityContact } from './security-contact.js'

function detailsText(row: EmailOutboxRow | undefined, lang: Lang): string {
  const lines: string[] = []
  const at = row?.created_at ? new Date(row.created_at) : null
  if (at && !Number.isNaN(at.getTime())) lines.push(securityWhenLine(lang, formatNoticeTime(at, lang)))
  if (row?.device_label) lines.push(securityDeviceLine(lang, row.device_label))
  return lines.join('\n')
}

/** The body, then the details as their own paragraph. Both parts come from this one string (layout.ts). */
function withDetails(body: string, row: EmailOutboxRow | undefined, lang: Lang): string {
  const details = detailsText(row, lang)
  return details ? `${body}\n\n${details}` : body
}

/**
 * The "if this was not you" block (NIST SP 800-63B-4 §4.6): the notice's steps, then where to report it (SECURITY_CONTACT,
 * or a workspace administrator when unset). Every security builder uses this footer.
 */
export function securityNoticeFooter(steps: string, lang: Lang): string {
  return `${steps}\n${securityContactLine(lang, securityContact()?.value ?? null)}`
}

export async function buildRecoveryMintedEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return {
    kind: 'send',
    message: renderNotice(ctx, recoveryMintedSubject(ctx.locale), withDetails(recoveryMintedBody(ctx.locale), rows[0], ctx.locale), {
      footer: { text: securityNoticeFooter(recoveryFooter(ctx.locale), ctx.locale) },
    }),
  }
}

export async function buildRecoveryUsedEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  // The subject states what happened, so it is clear from a lock-screen preview.
  return {
    kind: 'send',
    message: renderNotice(ctx, recoveryUsedSubject(ctx.locale), withDetails(recoveryUsedBody(ctx.locale), rows[0], ctx.locale), {
      footer: { text: securityNoticeFooter(recoveryFooter(ctx.locale), ctx.locale) },
    }),
  }
}

export const RECOVERY_MINTED_CLASS = 'recovery_codes_minted'
export const RECOVERY_USED_CLASS = 'recovery_codes_used'

registerEmailBuilder(RECOVERY_MINTED_CLASS, buildRecoveryMintedEmail)
registerEmailBuilder(RECOVERY_USED_CLASS, buildRecoveryUsedEmail)

// "Your sign-in details changed" notices, shaped like the two above. They differ only in wording, so one factory builds
// them all. Bursts are deduplicated in security-notice.ts. If several rows still arrive, the newest time is printed.
const SECURITY_CHANGE_TEXT: Record<SecurityChangeClass, { subject: (l: Lang) => string; body: (l: Lang) => string }> = {
  [PASSWORD_CHANGED_CLASS]: { subject: passwordChangedSubject, body: passwordChangedBody },
  [PASSWORD_RESET_CLASS]: { subject: passwordResetSubject, body: passwordResetBody },
  [PASSWORD_REMOVED_BY_ADMIN_CLASS]: { subject: passwordRemovedByAdminSubject, body: passwordRemovedByAdminBody },
  [FACTOR_ADDED_CLASS]: { subject: factorAddedSubject, body: factorAddedBody },
  [FACTOR_REMOVED_CLASS]: { subject: factorRemovedSubject, body: factorRemovedBody },
  [FACTOR_REMOVED_BY_ADMIN_CLASS]: { subject: factorRemovedByAdminSubject, body: factorRemovedByAdminBody },
  [EMAIL_CHANGED_CLASS]: { subject: emailChangedSubject, body: emailChangedBody },
  [OTHER_SESSIONS_SIGNED_OUT_CLASS]: { subject: otherSessionsSignedOutSubject, body: otherSessionsSignedOutBody },
  [APP_DISCONNECTED_CLASS]: { subject: appDisconnectedSubject, body: appDisconnectedBody },
  [IDENTITY_LINKED_CLASS]: { subject: identityLinkedSubject, body: identityLinkedBody },
  [IDENTITY_UNLINKED_CLASS]: { subject: identityUnlinkedSubject, body: identityUnlinkedBody },
  [IDENTITY_UNLINKED_BY_ADMIN_CLASS]: { subject: identityUnlinkedByAdminSubject, body: identityUnlinkedByAdminBody },
}

export function securityChangeBuilder(cls: SecurityChangeClass) {
  const words = SECURITY_CHANGE_TEXT[cls]
  return async (
    rows: EmailOutboxRow[], ctx: MailContext,
  ): Promise<EmailBuildResult> => {
    if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
    const newest = rows.reduce((a, b) => (new Date(b.created_at).getTime() > new Date(a.created_at).getTime() ? b : a))
    return {
      kind: 'send',
      message: renderNotice(ctx, words.subject(ctx.locale), withDetails(words.body(ctx.locale), newest, ctx.locale), {
        footer: { text: securityNoticeFooter(securityChangeFooter(ctx.locale), ctx.locale) },
      }),
    }
  }
}

for (const cls of Object.keys(SECURITY_CHANGE_TEXT) as SecurityChangeClass[]) registerEmailBuilder(cls, securityChangeBuilder(cls))
