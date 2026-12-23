import { describe, it, expect } from 'vitest'
import { enrollEligible, emailDomain, isEnrollPolicy, type EnrollInput } from '../auth/enroll-policy.js'

// Who may auto-enroll: domain enrollment needs a verified domain and a verified email, and group
// enrollment uses only the normalized claim.
const base = (o: Partial<EnrollInput>): EnrollInput => ({ policy: 'open', groups: [], verifiedDomains: [], allowedGroups: [], ...o })

describe('enrollEligible policy semantics', () => {
  it('open enrols any successful login (the seat cap bounds how many, not who)', () => {
    expect(enrollEligible(base({ policy: 'open', email: 'anyone@wherever.test' }))).toBe(true)
    expect(enrollEligible(base({ policy: 'open' }))).toBe(true)
  })

  it('invite_only never auto-enrols (only an invite accept does)', () => {
    expect(enrollEligible(base({ policy: 'invite_only', email: 'a@b.test', groups: ['admins'], allowedGroups: ['admins'], verifiedDomains: ['b.test'] }))).toBe(false)
  })
})

describe('enrollEligible requires proven domain ownership', () => {
  it('enrols when the email domain is verified', () => {
    expect(enrollEligible(base({ policy: 'domain', email: 'alice@corp.test', emailVerified: true, verifiedDomains: ['corp.test'] }))).toBe(true)
  })

  it('does not enrol an unverified domain, even the login domain', () => {
    // not in the verified set, so the entry has no effect
    expect(enrollEligible(base({ policy: 'domain', email: 'alice@corp.test', verifiedDomains: [] }))).toBe(false)
  })

  it('rejects a victim.com spoof by a tenant that has not proven the domain', () => {
    // the attacker set domain=victim.com but only proved ownership of attacker.test
    expect(enrollEligible(base({ policy: 'domain', email: 'bob@victim.com', verifiedDomains: ['attacker.test'] }))).toBe(false)
  })

  it('is case-insensitive and rejects malformed / multi-@ emails', () => {
    expect(enrollEligible(base({ policy: 'domain', email: 'A@Corp.TEST', emailVerified: true, verifiedDomains: ['corp.test'] }))).toBe(true)
    expect(enrollEligible(base({ policy: 'domain', email: 'weird@a@corp.test', verifiedDomains: ['corp.test'] }))).toBe(false)
    expect(enrollEligible(base({ policy: 'domain', email: 'nodomain', verifiedDomains: ['corp.test'] }))).toBe(false)
    expect(enrollEligible(base({ policy: 'domain', email: undefined, verifiedDomains: ['corp.test'] }))).toBe(false)
  })
})

describe('enrollEligible counts only IdP-verified email', () => {
  it('an unverified email never domain-enrolls, even on a verified domain', () => {
    // A brokered IdP may assert alice@corp.test unverified. The server rejects it regardless of the
    // upstream source configuration.
    expect(enrollEligible(base({ policy: 'domain', email: 'alice@corp.test', emailVerified: false, verifiedDomains: ['corp.test'] }))).toBe(false)
  })

  it('a missing email_verified claim never admits', () => {
    expect(enrollEligible(base({ policy: 'domain', email: 'alice@corp.test', emailVerified: null, verifiedDomains: ['corp.test'] }))).toBe(false)
    expect(enrollEligible(base({ policy: 'domain', email: 'alice@corp.test', verifiedDomains: ['corp.test'] }))).toBe(false) // omitted entirely
  })

  it('email_verified does not leak into other policies (open still admits, groups unaffected)', () => {
    expect(enrollEligible(base({ policy: 'open', emailVerified: false }))).toBe(true)
    expect(enrollEligible(base({ policy: 'groups', emailVerified: false, groups: ['eng'], allowedGroups: ['eng'] }))).toBe(true)
  })
})

describe('enrollEligible counts only the normalized groups claim', () => {
  it('enrols when a normalized group intersects the allow-list (case-insensitive)', () => {
    expect(enrollEligible(base({ policy: 'groups', groups: ['Engineering', 'people'], allowedGroups: ['engineering'] }))).toBe(true)
  })

  it('does not enrol when no group intersects', () => {
    expect(enrollEligible(base({ policy: 'groups', groups: ['contractors'], allowedGroups: ['engineering', 'admins'] }))).toBe(false)
  })

  it('an empty (or coerced-away) groups claim never enrols', () => {
    // coerceGroups turns a non-array claim into [] upstream.
    expect(enrollEligible(base({ policy: 'groups', groups: [], allowedGroups: ['engineering'] }))).toBe(false)
  })

  it('an empty allow-list never enrols even with groups present', () => {
    expect(enrollEligible(base({ policy: 'groups', groups: ['engineering'], allowedGroups: [] }))).toBe(false)
  })
})

describe('helpers', () => {
  it('emailDomain extracts the lower-cased domain of a single clean address', () => {
    expect(emailDomain('a@b.test')).toBe('b.test')
    expect(emailDomain('A@B.TEST')).toBe('b.test')
    expect(emailDomain('a@a@b.test')).toBeNull()
    expect(emailDomain('nope')).toBeNull()
    expect(emailDomain('')).toBeNull()
    expect(emailDomain(undefined)).toBeNull()
  })

  it('isEnrollPolicy guards the 4 values', () => {
    expect(isEnrollPolicy('open')).toBe(true)
    expect(isEnrollPolicy('domain')).toBe(true)
    expect(isEnrollPolicy('groups')).toBe(true)
    expect(isEnrollPolicy('invite_only')).toBe(true)
    expect(isEnrollPolicy('OPEN')).toBe(false)
    expect(isEnrollPolicy('anything')).toBe(false)
    expect(isEnrollPolicy(undefined)).toBe(false)
  })
})
