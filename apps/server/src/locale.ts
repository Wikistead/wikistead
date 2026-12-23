// Locale resolution for mail and pages. LANGS/Lang/isKnownLang come from @wikistead/i18n-shared.
import { LANGS, isKnownLang, type Lang } from '@wikistead/i18n-shared'
export { LANGS, isKnownLang }
export type { Lang }

const firstKnown = (...candidates: (string | null | undefined)[]): Lang => candidates.find(isKnownLang) ?? 'en'

// Mail: the member's choice, then the workspace default, then the language the app last showed
// (`members.ui_locale`), then 'en'. Unknown values fall through and are never an error.
export function resolveMailLocale(memberLocale: string | null, workspaceLang: string | null, uiLocale: string | null = null): Lang {
  return firstKnown(memberLocale, workspaceLang, uiLocale)
}

// Pages are read in the same browser as the app, so the app's language (`ui_locale`) comes first,
// then the mail language, the workspace default and 'en'.
export function resolvePageLocale(uiLocale: string | null, memberLocale: string | null, workspaceLang: string | null): Lang {
  return firstKnown(uiLocale, memberLocale, workspaceLang)
}

// The invitee has no member row. Use the workspace default, else the inviter's mail language, the
// language their screen shows (`shown`, sent by the app, never read from a header), then their last
// UI language.
export function resolveInviteLocale(a: { workspaceLang: string | null; inviter: { locale: string | null; ui_locale: string | null } | undefined; shown: unknown }): Lang {
  return firstKnown(a.workspaceLang, a.inviter?.locale, typeof a.shown === 'string' ? a.shown : null, a.inviter?.ui_locale)
}
