// platformOidcLabel() is the one reader of PLATFORM_OIDC_LABEL. It is purely cosmetic (never a
// gate), so the only contract worth testing is the string handling: unset, blank, and
// whitespace-only all read as "no label", and a real value is trimmed.
import { describe, it, expect, afterEach } from 'vitest'
import { platformOidcLabel } from '../auth/oidc.js'

describe('platformOidcLabel', () => {
  afterEach(() => {
    delete process.env.PLATFORM_OIDC_LABEL
  })

  it('unset → null (the default for self-hosted deployments)', () => {
    delete process.env.PLATFORM_OIDC_LABEL
    expect(platformOidcLabel()).toBeNull()
  })

  it('empty string → null', () => {
    process.env.PLATFORM_OIDC_LABEL = ''
    expect(platformOidcLabel()).toBeNull()
  })

  it('whitespace-only → null (a stray blank value must not ship an empty button)', () => {
    process.env.PLATFORM_OIDC_LABEL = '   '
    expect(platformOidcLabel()).toBeNull()
  })

  it('trims surrounding whitespace off a real value', () => {
    process.env.PLATFORM_OIDC_LABEL = '  Wikistead  '
    expect(platformOidcLabel()).toBe('Wikistead')
  })

  it('passes an already-clean value through unchanged', () => {
    process.env.PLATFORM_OIDC_LABEL = 'Acme SSO'
    expect(platformOidcLabel()).toBe('Acme SSO')
  })
})
