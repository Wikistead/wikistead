import { describe, it, expect, beforeEach } from 'vitest'
import {
  registerEmailDriver, registerEmailDriverResolver, resolveTenantEmailDriver,
  type EmailDriver,
} from '@wikistead/hooks'

const mk = (tag: string): EmailDriver & { tag: string } => ({ tag, send: async () => {} })

// Module-global state: reset both slots before each case.
beforeEach(() => {
  registerEmailDriverResolver(() => null)
  // @ts-expect-error null resets the slot
  registerEmailDriver(null)
})

describe('resolveTenantEmailDriver', () => {
  it('nothing registered → the caller fallback', () => {
    const fb = mk('fallback')
    expect(resolveTenantEmailDriver({ tenantId: 't1', plan: 'free' }, fb)).toBe(fb)
  })

  it('a registered global beats the fallback', () => {
    const g = mk('global')
    registerEmailDriver(g)
    expect(resolveTenantEmailDriver({ tenantId: 't1', plan: 'free' }, mk('fallback'))).toBe(g)
  })

  it('the resolver wins when it returns a driver', () => {
    const managed = mk('managed')
    registerEmailDriver(mk('global'))
    registerEmailDriverResolver((ctx) => (ctx.tenantId === 'routed-tenant' ? managed : null))
    expect(resolveTenantEmailDriver({ tenantId: 'routed-tenant', plan: 'team' }, mk('fb'))).toBe(managed)
  })

  it('a resolver returning null falls through to the default', () => {
    const g = mk('global')
    registerEmailDriver(g)
    registerEmailDriverResolver(() => null)
    expect(resolveTenantEmailDriver({ tenantId: 'unrouted-tenant', plan: 'free' }, mk('fb'))).toBe(g)
  })
})
