// The three mails of an invite-link join request (approval on). Transactional, no fold
// key, no unsubscribe, in the shape of invite-link-seat-full-admin-builder.ts. They carry no token: the
// admin's button opens the members page (sign-in required), the approved requester's opens sign-in.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import {
  INVITE_LINK_REQUEST_ADMIN_CLASS, INVITE_LINK_REQUEST_APPROVED_CLASS, INVITE_LINK_REQUEST_DENIED_CLASS,
} from './invite-link-request-classes.js'
import {
  inviteLinkRequestAdminSubject, inviteLinkRequestAdminBody, inviteLinkRequestAdminButton,
  inviteLinkRequestApprovedSubject, inviteLinkRequestApprovedBody, inviteLinkRequestApprovedButton,
  inviteLinkRequestDeniedSubject, inviteLinkRequestDeniedBody,
} from './catalog.js'

export const INVITE_LINK_REQUESTS_PAGE_PATH = '/admin/members'

export const inviteLinkRequestAdminMessage = (ctx: MailContext) =>
  renderNotice(ctx, inviteLinkRequestAdminSubject(ctx.locale), inviteLinkRequestAdminBody(ctx.locale), {
    button: ctx.baseUrl ? { label: inviteLinkRequestAdminButton(ctx.locale), href: `${ctx.baseUrl}${INVITE_LINK_REQUESTS_PAGE_PATH}` } : undefined,
  })
export const inviteLinkRequestApprovedMessage = (ctx: MailContext) =>
  renderNotice(ctx, inviteLinkRequestApprovedSubject(ctx.locale), inviteLinkRequestApprovedBody(ctx.locale), {
    button: ctx.baseUrl ? { label: inviteLinkRequestApprovedButton(ctx.locale), href: `${ctx.baseUrl}/login` } : undefined,
  })
export const inviteLinkRequestDeniedMessage = (ctx: MailContext) =>
  renderNotice(ctx, inviteLinkRequestDeniedSubject(ctx.locale), inviteLinkRequestDeniedBody(ctx.locale))

const build = (message: (ctx: MailContext) => ReturnType<typeof renderNotice>) =>
  async (rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> =>
    rows.length === 0 ? { kind: 'skip', reason: 'no rows' } : { kind: 'send', message: message(ctx) }

export const buildInviteLinkRequestAdminEmail = build(inviteLinkRequestAdminMessage)
export const buildInviteLinkRequestApprovedEmail = build(inviteLinkRequestApprovedMessage)
export const buildInviteLinkRequestDeniedEmail = build(inviteLinkRequestDeniedMessage)

registerEmailBuilder(INVITE_LINK_REQUEST_ADMIN_CLASS, buildInviteLinkRequestAdminEmail)
registerEmailBuilder(INVITE_LINK_REQUEST_APPROVED_CLASS, buildInviteLinkRequestApprovedEmail)
registerEmailBuilder(INVITE_LINK_REQUEST_DENIED_CLASS, buildInviteLinkRequestDeniedEmail)
