// Where a member reports a security event they did not cause (NIST SP 800-63B-4 §4.6: notifications must include
// contact information in case the recipient repudiates the event).
//
// SECURITY_CONTACT is one deployment-wide setting. Unset, security mail says to contact a workspace administrator
// (or the service operator, for account mail).
//
// The value must be an email address or an https URL; anything else fails the boot check
// (`assertSecurityContactConfig`). At send time an invalid value is treated as unset so no mail is lost.

type Env = Record<string, string | undefined>

export type SecurityContact = { kind: 'email' | 'url'; value: string }

const EMAIL_RE = /^[^\s@<>"'()\\,;:]+@[^\s@<>"'()\\,;:]+\.[^\s@<>"'()\\,;:.]+$/

/** Parse a raw value. Blank gives null and malformed gives an Error naming what is wrong. */
export function parseSecurityContact(raw: string | undefined): SecurityContact | null | Error {
  const v = (raw ?? '').trim()
  if (v === '') return null
  if (/^https:\/\//i.test(v)) {
    let u: URL
    try {
      u = new URL(v)
    } catch {
      return new Error('is not a valid URL')
    }
    if (u.username || u.password) return new Error('must not carry credentials')
    if (/\s/.test(v)) return new Error('must not contain whitespace')
    return { kind: 'url', value: u.toString() }
  }
  if (EMAIL_RE.test(v) && v.length <= 254) return { kind: 'email', value: v }
  return new Error('must be an email address or an https:// URL')
}

/** The configured contact, or null when unset or (past the boot check) invalid. */
export function securityContact(env: Env = process.env): SecurityContact | null {
  const parsed = parseSecurityContact(env.SECURITY_CONTACT)
  return parsed instanceof Error ? null : parsed
}

/** Boot check: a set SECURITY_CONTACT must be an email address or an https URL. */
export function assertSecurityContactConfig(env: Env = process.env): void {
  const parsed = parseSecurityContact(env.SECURITY_CONTACT)
  if (parsed instanceof Error) {
    throw new Error(
      `SECURITY_CONTACT=${JSON.stringify(env.SECURITY_CONTACT)} ${parsed.message}: set it to an email address `
      + '(security@example.com) or an https URL (https://example.com/security), or leave it unset.',
    )
  }
}
