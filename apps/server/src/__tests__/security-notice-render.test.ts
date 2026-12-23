// Every security notice in every language, rendered by the real builders: no link, unsubscribe header,
// address or raw User-Agent. The time is in the recipient's language and marked UTC, the browser line
// appears only when present, and each ends with the "wasn't you?" footer.
import { describe, it, expect } from 'vitest'
import { LANGS, type Lang } from '../locale.js'
import { securityChangeBuilder } from '../email/security-builder.js'
import { formatNoticeTime } from '../email/notice-time.js'
import { SECURITY_CHANGE_CLASSES } from '../email/security-classes.js'
import { securityChangeFooter } from '../email/catalog.js'
import type { EmailOutboxRow } from '../email/outbox.js'

const branding = { productName: 'Wikistead', displayName: null, logoUrl: null, whitelabel: false }
const AT = new Date('2026-10-13T08:05:00Z')
const row = (cls: string, over: Partial<EmailOutboxRow> = {}): EmailOutboxRow => ({
  id: 'r', tenant_id: 't', member_sub: 'secnotice-render-xq7', class: cls, notification_id: null, fold_key: null, attempts: 0,
  to_address: null, device_label: 'Safari · iOS', created_at: AT, ...over,
})

describe('every notice, every language', () => {
  it('covers all twelve languages and every class', () => {
    expect(LANGS.length).toBe(12)
    expect(SECURITY_CHANGE_CLASSES.length).toBeGreaterThanOrEqual(11)
  })

  for (const cls of SECURITY_CHANGE_CLASSES) {
    it(`${cls} renders time, browser and footer in each language, without links or ids`, async () => {
      const subjects = new Set<string>()
      for (const lang of LANGS as readonly Lang[]) {
        const built = await securityChangeBuilder(cls)([row(cls, cls === 'email_changed' ? { to_address: 'old-secnotice@x.test' } : {})], {
          tenantId: 't', baseUrl: 'https://wiki.example.test', branding, locale: lang,
        })
        expect(built.kind).toBe('send')
        if (built.kind !== 'send') continue
        const m = built.message
        subjects.add(m.subject)
        expect(m.text, `${lang}: the time`).toContain(formatNoticeTime(AT, lang))
        expect(m.text, `${lang}: the browser`).toContain('Safari · iOS')
        expect(m.text, `${lang}: the footer`).toContain(securityChangeFooter(lang))
        expect(m.html).toContain('Safari · iOS')
        // The HTML layout has the logo link. The body and text part have none.
        expect(m.text, `${lang}: no link in the text part`).not.toMatch(/https?:\/\//)
        expect(m.html, `${lang}: no anchor in the HTML part`).not.toMatch(/<a\s/i)
        expect(m.headers?.['List-Unsubscribe'], `${lang}: no unsubscribe`).toBeUndefined()
        expect(m.text + m.html, `${lang}: no old address in the content`).not.toContain('old-secnotice@x.test')
        expect(m.text + m.html, `${lang}: no member id`).not.toContain('secnotice-render-xq7')
      }
      expect(subjects.size, 'one subject per language').toBe(LANGS.length)
    })
  }

  it('omits the browser line when the row has none', async () => {
    const built = await securityChangeBuilder('factor_removed_by_admin')([row('factor_removed_by_admin', { device_label: null })], {
      tenantId: 't', baseUrl: null, branding, locale: 'en',
    })
    expect(built.kind === 'send' && built.message.text).not.toContain('Browser:')
  })

  it('names the time zone it prints in', () => {
    // `\s`: newer ICU puts a narrow no-break space before AM.
    expect(formatNoticeTime(AT, 'en')).toMatch(/^October 13, 2026 at 8:05\sAM \(UTC\)$/)
    expect(formatNoticeTime(AT, 'ja')).toBe('2026年10月13日 8:05 (UTC)')
  })
})
