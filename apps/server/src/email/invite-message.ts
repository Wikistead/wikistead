// Invitation mail and the acceptance page's one-time code mail. The recipient is not a member yet,
// so names pass through stranger-names.ts.
import type { Lang } from '../locale.js'
import { renderMail, type RenderedMail } from './layout.js'
import type { EmailBranding } from './outbox.js'
import { formatNoticeTime } from './notice-time.js'
import { strangerName, unlinkable } from './stranger-names.js'
import {
  inviteAcceptLabel, inviteCodeExpiry, inviteCodeIgnore, inviteCodeIntro, inviteCodeSubject, inviteExpires, inviteIgnore,
  inviteSentence, inviteSentenceBy, inviteSubject,
} from './catalog.js'

type InviteBase = { lang: Lang; branding: EmailBranding; baseUrl: string | null; slug: string }

/** The workspace's display name if usable, else its slug. The header uses the same. */
function workspaceIdentity(a: InviteBase): { workspace: string; branding: EmailBranding } {
  const name = strangerName(a.branding.displayName)
  return { workspace: name ?? a.slug, branding: { ...a.branding, displayName: name && unlinkable(name) } }
}

export function inviteMessage(a: InviteBase & { inviterName: string | null; url: string; expiresAt: Date | null }): RenderedMail {
  const { workspace, branding } = workspaceIdentity(a)
  const product = branding.productName
  const inviter = strangerName(a.inviterName)
  return renderMail({
    branding, baseUrl: a.baseUrl, lang: a.lang,
    subject: inviteSubject(a.lang, workspace, product),
    blocks: [
      { p: (v) => (inviter
        ? inviteSentenceBy(a.lang, v(unlinkable(inviter)), v(unlinkable(workspace)), product)
        : inviteSentence(a.lang, v(unlinkable(workspace)), product)) },
      { button: { label: inviteAcceptLabel(a.lang), href: a.url } },
      ...(a.expiresAt ? [{ note: inviteExpires(a.lang, formatNoticeTime(a.expiresAt, a.lang)) }] : []),
    ],
    footer: { text: inviteIgnore(a.lang) },
  })
}

export function inviteCodeMessage(a: InviteBase & { code: string }): RenderedMail {
  const { workspace, branding } = workspaceIdentity(a)
  return renderMail({
    branding, baseUrl: a.baseUrl, lang: a.lang,
    subject: inviteCodeSubject(a.lang, workspace),
    blocks: [
      { p: (v) => inviteCodeIntro(a.lang, v(unlinkable(workspace))) },
      { code: a.code },
      { note: inviteCodeExpiry(a.lang) },
    ],
    footer: { text: inviteCodeIgnore(a.lang) },
  })
}
