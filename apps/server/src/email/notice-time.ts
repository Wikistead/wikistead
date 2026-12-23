import type { Lang } from '../locale.js'

/**
 * When it happened, in the recipient's language, and from which browser if known. The time is the
 * row's `created_at` in UTC, labelled as such, since members have no time zone. The device is the
 * coarse label from auth/user-agent.ts, never an IP or raw User-Agent.
 */
export function formatNoticeTime(at: Date, lang: Lang): string {
  return `${new Intl.DateTimeFormat(lang, { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' }).format(at)} (UTC)`
}
