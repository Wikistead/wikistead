// A message saying "member" would mislead: only exempt administrators count.
import { describe, it, expect } from 'vitest'
import { SSO_FLOOR_REFUSAL } from '../auth/login-methods.js'

describe('SSO floor refusal messages', () => {
  it('names an administrator in every message', () => {
    for (const [key, sentence] of Object.entries(SSO_FLOOR_REFUSAL)) {
      expect(sentence, `${key} should name an administrator`).toContain('exempt administrator')
      expect(sentence, `${key} should not suggest an ordinary member`).not.toMatch(/exempt member/i)
    }
  })

  it('keeps the reason in the explanatory message', () => {
    // Without this clause, an operator could satisfy the rule with someone who cannot administer anything.
    expect(SSO_FLOOR_REFUSAL.needAnExemptAdmin).toContain('the one who can fix things')
  })
})
