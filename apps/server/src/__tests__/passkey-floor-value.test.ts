import { describe, it, expect } from 'vitest'
import { floorFor } from '../auth/factor-policy.js'

/**
 * The one test that writes the passkey floor as a literal. It is two keys (not two admins) because a
 * passkey, unlike a TOTP secret, has no backup.
 */
describe('the passkey floor', () => {
  it('is two', () => {
    expect(floorFor('passkey'), 'the passkey floor changed').toBe(2)
  })

  it('no other stance has a floor above one', () => {
    // A TOTP-only tenant should not have to enrol a second app.
    expect(floorFor('totp')).toBe(1)
    expect(floorFor('any')).toBe(1)
  })
})
