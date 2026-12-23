// The password-reset mail. routes/auth-local.ts sends it directly, since it carries a token and the outbox stores only a pointer.
import type { Lang } from '../locale.js'
import { renderMail, type RenderedMail } from './layout.js'
import type { EmailBranding } from './outbox.js'
import { resetIgnore, resetIntro, resetLinkHint, resetLinkLabel, resetSubject } from './catalog.js'

export function resetMessage(a: { lang: Lang; branding: EmailBranding; baseUrl: string | null; url: string }): RenderedMail {
  return renderMail({
    branding: a.branding, baseUrl: a.baseUrl, lang: a.lang,
    subject: resetSubject(a.lang, a.branding.productName),
    blocks: [{ p: resetIntro(a.lang) }, { button: { label: resetLinkLabel(a.lang), href: a.url } }, { note: resetLinkHint(a.lang) }],
    footer: { text: resetIgnore(a.lang) },
  })
}
