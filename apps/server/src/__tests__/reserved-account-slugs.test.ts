// The account pages live on the platform host, so a workspace named `account` or `accounts` could
// pass for a sign-in page.
import { describe, it, expect } from 'vitest'
import { isValidSlug } from '../auth/provisioning.js'

describe('account names are not workspace slugs', () => {
  it('refuses `account` and `accounts`', () => {
    for (const s of ['account', 'accounts']) expect(isValidSlug(s), s).toBe(false)
  })
  it('accepts a slug that only contains one', () => {
    for (const s of ['accounts-team', 'my-account', 'accounting']) expect(isValidSlug(s), s).toBe(true)
  })
})
