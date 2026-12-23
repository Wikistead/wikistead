import { describe, it, expect } from 'vitest'
import { notFound, entitlementDenied } from '../entitlement-ux.js'

describe('access-loss disclosure shapes', () => {
  it('authz loss is a 404 with no upgrade hint', () => {
    const e = notFound()
    expect(e.statusCode).toBe(404)
    expect(e.upgrade).toBeUndefined()    // no hint that restricted content exists
    expect(e.code).toBeUndefined()
  })

  it('entitlement loss is a 403 with a stable code and upgrade affordance', () => {
    const e = entitlementDenied('api', 'API keys are not available on this plan')
    expect(e.statusCode).toBe(403)       // not 404: the content still exists
    expect(e.code).toBe('api_not_entitled')
    expect(e.upgrade).toBe(true)         // the owner can upgrade to restore access
  })

  it('derives the per-feature code consistently', () => {
    expect(entitlementDenied('custom_domain').code).toBe('custom_domain_not_entitled')
    expect(entitlementDenied('saml').code).toBe('saml_not_entitled')
  })
})
