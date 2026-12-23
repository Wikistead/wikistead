// NIST SP 800-63B-4 §4.6: security mails must include contact information. New ones are found from
// `registerEmailBuilder(` calls and from catalogue entries addressed to someone who did not act.
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LANGS, type Lang } from '../locale.js'
import * as catalog from '../email/catalog.js'
import { securityContactLine } from '../email/catalog.js'
import { esc } from '../email/layout.js'
import { registeredEmailBuilders, type EmailOutboxRow } from '../email/outbox.js'
import { accountDeletionLinkMessage } from '../email/account-deletion-link-message.js'
import { assertSecurityContactConfig, parseSecurityContact, securityContact } from '../email/security-contact.js'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Every outbox class. `true` = a security notice (must name the contact). A string gives the reason it is not one. */
const CLASS_LEDGER: Record<string, true | string> = {
  recovery_codes_minted: true,
  recovery_codes_used: true,
  password_changed: true,
  password_reset: true,
  password_removed_by_admin: true,
  factor_added: true,
  factor_removed: true,
  factor_removed_by_admin: true,
  email_changed: true,
  other_sessions_signed_out: true,
  app_disconnected: true,
  identity_linked: true,
  identity_unlinked: true,
  identity_unlinked_by_admin: true,
  mention: 'a content notification, not an account event',
  digest: 'a content notification, not an account event',
  scim_offboarding_deferred: 'tells the member their directory removal is pending; it already sends them to a workspace administrator',
  account_deletion_scheduled: 'confirms a deletion the member asked for after re-authenticating; the way back is "Keep my account"',
  account_deletion_blocked_sole_admin: 'a guard report on the member\'s own pending deletion, not a repudiable event',
  account_deletion_blocked_sole_member: 'a guard report on the member\'s own pending deletion, not a repudiable event',
  account_deletion_blocked_admin_notice: 'an administrator notice about a member, not an event on the reader\'s account',
  data_export_ready: 'the member\'s own export, behind a sign-in; not an account security event',
  seat_overage_frozen_member: 'a billing state of the workspace, not an event on the reader\'s sign-in',
  seat_overage_frozen_admin: 'an administrator billing notice',
  seat_quantity_changed_admin: 'an administrator billing notice',
  invite_seat_charge_failed_admin: 'an administrator billing notice',
  invite_link_seat_full_admin: 'an administrator billing notice',
  invite_link_request_admin: 'an administrator notice that join requests wait, not an event on the reader\'s account',
  invite_link_request_approved: 'the answer to a join request the reader made, not an account security event',
  invite_link_request_denied: 'the answer to a join request the reader made; the reader is not a member',
  webhook_disabled_admin: 'an administrator integration notice',
  workspace_removal_requested: 'a workspace lifecycle notice to administrators, not an event on the reader\'s account',
  workspace_removal_reminder: 'a workspace lifecycle notice to administrators, not an event on the reader\'s account',
  workspace_removal_restored: 'a workspace lifecycle notice to administrators, not an event on the reader\'s account',
  plan_grant_ending: 'an administrator billing notice',
  plan_grant_ended: 'an administrator billing notice',
}

const CONTACT_EMAIL = 'security-team@example.test'
const CONTACT_URL = 'https://help.example.test/report-issue'
const branding = { productName: 'Wikistead', displayName: null, logoUrl: null, whitelabel: false }
const AT = new Date('2026-12-17T08:05:00Z')
const row = (cls: string): EmailOutboxRow => ({
  id: 'r', tenant_id: 't', member_sub: 'seccontact-xq7', class: cls, notification_id: null, fold_key: null, attempts: 0,
  to_address: cls === 'email_changed' ? 'old-seccontact@x.test' : null, device_label: 'Firefox · Linux', created_at: AT,
})

/** Source files (not tests) that register an outbox builder, walked from the tree. */
function builderModules(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name !== '__tests__' && name !== 'node_modules' && name !== 'dist') builderModules(p, out)
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !/\.d\.ts$/.test(name)) {
      const src = readFileSync(p, 'utf8')
      if (/\bregisterEmailBuilder\(/.test(src) && !/export function registerEmailBuilder/.test(src)) out.push(p)
    }
  }
  return out
}

const saved = process.env.SECURITY_CONTACT
afterEach(() => {
  if (saved === undefined) delete process.env.SECURITY_CONTACT
  else process.env.SECURITY_CONTACT = saved
})

describe('the outbox security notices name a contact', () => {
  let modules: string[] = []
  beforeAll(async () => {
    delete process.env.SECURITY_CONTACT
    modules = builderModules(SRC)
    for (const m of modules) await import(pathToFileURL(m).href)
  })

  for (const [contact, label] of [[CONTACT_EMAIL, 'an email address'], [CONTACT_URL, 'an https URL'], [null, 'unset']] as const) {
    it(`every security class prints the contact (${label}) in all twelve languages, in both parts`, async () => {
      if (contact) process.env.SECURITY_CONTACT = contact
      else delete process.env.SECURITY_CONTACT
      const security = Object.entries(CLASS_LEDGER).filter(([, v]) => v === true).map(([k]) => k)
      expect(security.length).toBe(14)
      let judged = 0
      for (const cls of security) {
        const build = registeredEmailBuilders().get(cls)!
        for (const lang of LANGS as readonly Lang[]) {
          const built = await build([row(cls)], { tenantId: 't', baseUrl: 'https://wiki.example.test', branding, locale: lang })
          expect(built.kind, `${cls}/${lang}`).toBe('send')
          if (built.kind !== 'send') continue
          const line = securityContactLine(lang, contact)
          expect(built.message.text, `${cls}/${lang}: text`).toContain(line)
          // The HTML part has the same line, escaped by layout.ts `esc`.
          expect(built.message.html, `${cls}/${lang}: html`).toContain(esc(line))
          if (contact) expect(built.message.text).toContain(contact)
          judged++
        }
      }
      expect(judged).toBe(14 * LANGS.length)
    })
  }

  it('a contact value is escaped into the HTML part, never spliced as markup', async () => {
    // parseSecurityContact already rejects `<` in an address. This checks the builder escapes a URL query.
    process.env.SECURITY_CONTACT = 'https://help.example.test/r?a=1&b=2'
    const built = await registeredEmailBuilders().get('password_changed')!([row('password_changed')], { tenantId: 't', baseUrl: null, branding, locale: 'en' })
    expect(built.kind === 'send' && built.message.html).toContain('https://help.example.test/r?a=1&amp;b=2')
  })
})

describe('catalogue "not you" entries', () => {
  it('the account-deletion link mail names the contact in every language, set and unset', () => {
    for (const contact of [CONTACT_EMAIL, null]) {
      if (contact) process.env.SECURITY_CONTACT = contact
      else delete process.env.SECURITY_CONTACT
      for (const lang of LANGS as readonly Lang[]) {
        const m = accountDeletionLinkMessage({
          lang, branding: { productName: 'Wikistead', displayName: null, logoUrl: null, whitelabel: false }, baseUrl: 'https://wiki.example.test',
          url: 'https://wiki.example.test/settings/account?x=1', minutes: 15,
        })
        const line = securityContactLine(lang, contact)
        expect(m.text, `${lang}: text`).toContain(line)
        expect(m.html, `${lang}: html`).toContain(esc(line))
      }
    }
  })

  it('does not repeat the administrator line in footers', () => {
    for (const lang of LANGS as readonly Lang[]) {
      const unset = securityContactLine(lang, null)
      for (const f of [catalog.recoveryFooter(lang), catalog.securityChangeFooter(lang), catalog.accountDeletionLinkIgnore(lang)]) {
        expect(f).not.toContain(unset)
      }
    }
  })
})

describe('SECURITY_CONTACT is an email address or an https URL', () => {
  it('accepts both, and blank as unset', () => {
    expect(parseSecurityContact('security@example.com')).toEqual({ kind: 'email', value: 'security@example.com' })
    expect(parseSecurityContact(' https://example.com/security ')).toEqual({ kind: 'url', value: 'https://example.com/security' })
    expect(parseSecurityContact('')).toBeNull()
    expect(parseSecurityContact(undefined)).toBeNull()
  })

  for (const bad of ['http://example.com/security', 'javascript:alert(1)', 'mailto:security@example.com', 'security', 'a b@example.com',
    '<x@example.com>', 'https://user:pw@example.com/', 'https://example.com/a b', 'ftp://example.com']) {
    it(`refuses ${JSON.stringify(bad)} at boot, and reads it as unset at send time`, () => {
      expect(parseSecurityContact(bad)).toBeInstanceOf(Error)
      expect(() => assertSecurityContactConfig({ SECURITY_CONTACT: bad })).toThrow(/SECURITY_CONTACT/)
      expect(securityContact({ SECURITY_CONTACT: bad })).toBeNull()
    })
  }

  it('lets the boot through when unset or valid', () => {
    expect(() => assertSecurityContactConfig({})).not.toThrow()
    expect(() => assertSecurityContactConfig({ SECURITY_CONTACT: 'security@example.com' })).not.toThrow()
  })
})
