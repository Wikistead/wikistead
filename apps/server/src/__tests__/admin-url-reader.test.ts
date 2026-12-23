// The admin database URL is read only through requireAdminUrl and never falls back to DATABASE_URL.
import { describe, it, expect } from 'vitest'
import { requireAdminUrl } from '../db/admin-url.js'

describe('requireAdminUrl, the one reader of the admin connection', () => {
  it('refuses when the variable is unset, empty or blank, and names what needs it', () => {
    for (const bad of [undefined, '', '   ', '\t\n']) {
      expect(() => requireAdminUrl('the frobnicator', { DATABASE_ADMIN_URL: bad } as NodeJS.ProcessEnv)).toThrow(/DATABASE_ADMIN_URL is required for the frobnicator/)
    }
  })

  it('never answers with the runtime DATABASE_URL, even when that is the only URL set', () => {
    expect(() => requireAdminUrl('x', { DATABASE_URL: 'postgres://app:pw@db/app' } as NodeJS.ProcessEnv)).toThrow(/DATABASE_ADMIN_URL is required/)
  })

  it('returns the admin URL when it is set', () => {
    expect(requireAdminUrl('x', { DATABASE_ADMIN_URL: 'postgres://admin:pw@db/app', DATABASE_URL: 'postgres://app:pw@db/app' } as NodeJS.ProcessEnv)).toBe('postgres://admin:pw@db/app')
  })
})
