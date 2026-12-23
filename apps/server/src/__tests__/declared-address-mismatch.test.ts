// A declared workspace address that names a host the deployment does not serve is reported (log + invite response),
// never silently turned into links to a domain nobody answers on. Pure decision tested here.
import { describe, it, expect } from 'vitest'
import { declaredAddressMismatch, type TenantAddress } from '../email/base-url.js'

const addr = (url: string, source: TenantAddress['source']): TenantAddress => ({ url, ranOut: [], source })

describe('declaredAddressMismatch', () => {
  it('reports a composed address on a different domain than the one serving the request', () => {
    expect(declaredAddressMismatch(addr('https://acme.wikistead.example.com', 'compose'), 'acme.demo.example.net'))
      .toEqual({ declared: 'acme.wikistead.example.com', served: 'acme.demo.example.net' })
  })

  it('reports a template address the same way', () => {
    expect(declaredAddressMismatch(addr('https://wiki.example.com/acme', 'template'), 'acme.other.test')).toEqual({ declared: 'wiki.example.com', served: 'acme.other.test' })
  })

  it('is silent when the hosts match, ignoring case and the port (a proxy may rewrite the port)', () => {
    expect(declaredAddressMismatch(addr('https://acme.wikistead.example.com', 'compose'), 'ACME.wikistead.example.com:3000')).toBeNull()
    expect(declaredAddressMismatch(addr('http://acme.localhost:5173', 'compose'), 'acme.localhost:8080')).toBeNull()
  })

  it('never compares a verified custom domain, which normally differs from the slug host', () => {
    expect(declaredAddressMismatch(addr('https://docs.acme.com', 'custom_domain'), 'acme.wikistead.example.com')).toBeNull()
  })

  it('is silent with no address or no Host header (nothing to compare)', () => {
    expect(declaredAddressMismatch({ url: null, ranOut: ['no WKS_PUBLIC_BASE_URL'] }, 'acme.example.com')).toBeNull()
    expect(declaredAddressMismatch(addr('https://acme.example.com', 'compose'), undefined)).toBeNull()
    expect(declaredAddressMismatch(addr('https://acme.example.com', 'compose'), '')).toBeNull()
  })
})
