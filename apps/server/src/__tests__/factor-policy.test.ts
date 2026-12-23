import { describe, it, expect } from 'vitest'
import { factorVerdict, sessionVerdict, PRINCIPALS_OUTSIDE_POLICY } from '../auth/factor-policy.js'
import type { SessionDoor } from '../auth/session.js'

const DOORS: SessionDoor[] = ['local', 'local+factor', 'federated', 'operator']

describe('with the policy off', () => {
  it('admits every sign-in method', () => {
    for (const door of DOORS) {
      expect(factorVerdict({ policyOn: false, door }), `${door} with the policy off`).toBe('admit')
    }
  })
})

describe('with the policy on', () => {
  it('asks only local sign-ins', () => {
    // Assert the whole partition so a constant answer cannot pass.
    const asked = DOORS.filter((door) => factorVerdict({ policyOn: true, door }) === 'require-factor')
    expect(asked, 'only local is asked').toEqual(['local'])
  })

  it('admits a local sign-in that passed the factor', () => {
    expect(factorVerdict({ policyOn: true, door: 'local+factor' })).toBe('admit')
  })

  it('admits a federated sign-in', () => {
    // The product cannot verify what the IdP asked (`acr_values` is not sent, `amr` is discarded).
    expect(factorVerdict({ policyOn: true, door: 'federated' })).toBe('admit')
  })

  it('admits the operator break-glass', () => {
    // A self-hoster who lost every authenticator would otherwise be locked out.
    expect(factorVerdict({ policyOn: true, door: 'operator' })).toBe('admit')
  })
})

describe('a session without a recorded sign-in method', () => {
  it('is asked for a factor', () => {
    // An existing cookie must not bypass the policy.
    expect(sessionVerdict({}, true), 'no door recorded').toBe('require-factor')
    expect(sessionVerdict({ door: undefined }, true), 'explicitly absent').toBe('require-factor')
  })

  it('is admitted while the policy is off', () => {
    expect(sessionVerdict({}, false)).toBe('admit')
  })

  it('uses the recorded method when present', () => {
    expect(sessionVerdict({ door: 'federated' }, true)).toBe('admit')
    expect(sessionVerdict({ door: 'local' }, true)).toBe('require-factor')
  })
})

describe('principals outside the policy', () => {
  it('lists the exempt principals', () => {
    // Most ways of creating a member principal never touch a session, so the exemptions are listed
    // explicitly.
    expect([...PRINCIPALS_OUTSIDE_POLICY].sort())
      .toEqual(['api-key', 'dev-token', 'guest', 'mcp-oauth', 'oidc-bearer'])
  })
})
