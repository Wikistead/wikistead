import { describe, it, expect, afterEach } from 'vitest'
import { coerceEmailVerified } from '../auth/oidc.js'

const ENV_KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_SOCIAL_PROVIDERS', 'PLATFORM_SOCIAL_HINT_PARAM'] as const
const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]] as const))
afterEach(() => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

describe('coerceEmailVerified', () => {
  it('true only for boolean true / string "true"', () => {
    expect(coerceEmailVerified(true)).toBe(true)
    expect(coerceEmailVerified('true')).toBe(true)
  })
  it('false for boolean false / string "false"', () => {
    expect(coerceEmailVerified(false)).toBe(false)
    expect(coerceEmailVerified('false')).toBe(false)
  })
  it('null (unknown) for anything else', () => {
    for (const junk of [undefined, null, 1, 0, 'yes', 'TRUE ', '', {}, []]) {
      expect(coerceEmailVerified(junk)).toBe(null)
    }
  })
})
