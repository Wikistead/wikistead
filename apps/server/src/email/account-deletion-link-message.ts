// The account-deletion link mail. routes/account-deletion.ts sends it inline, bypassing the outbox. It is
// built here so tests can render it. Like the other security notices, it says where to report an event the
// recipient did not cause (NIST SP 800-63B-4 §4.6).
import type { Lang } from '../locale.js'
import { renderMail, type RenderedMail } from './layout.js'
import type { EmailBranding } from './outbox.js'
import {
  accountDeletionLinkIgnore, accountDeletionLinkIntro, accountDeletionLinkHint, accountDeletionLinkLabel, accountDeletionLinkSubject,
  securityContactLine,
} from './catalog.js'
import { securityContact } from './security-contact.js'

export function accountDeletionLinkMessage(a: { lang: Lang; branding: EmailBranding; baseUrl: string | null; url: string; minutes: number }): RenderedMail {
  return renderMail({
    branding: a.branding, baseUrl: a.baseUrl, lang: a.lang,
    subject: accountDeletionLinkSubject(a.lang, a.branding.productName),
    blocks: [
      { p: accountDeletionLinkIntro(a.lang) },
      { button: { label: accountDeletionLinkLabel(a.lang), href: a.url } },
      { note: accountDeletionLinkHint(a.lang, a.minutes) },
    ],
    footer: { text: `${accountDeletionLinkIgnore(a.lang)}\n${securityContactLine(a.lang, securityContact()?.value ?? null)}` },
  })
}
