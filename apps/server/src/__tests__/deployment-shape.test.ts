// `/entitlements` reports `selfHosted` from what is registered and ignores the plan, so the
// client can offer the setup guide only to self-hosters.
import { describe, it, expect, afterEach } from 'vitest'
import {
  isManagedDeployment, registerEntitlementsResolver, resetEntitlementsResolver, resolveEntitlements, UNLIMITED,
} from '@wikistead/entitlements'

afterEach(() => resetEntitlementsResolver())

/** What GET /entitlements answers, in the one line the route builds it from (billing.ts). */
const payload = (plan: string) => ({ ...resolveEntitlements(plan), selfHosted: !isManagedDeployment() })

describe('the deployment shape comes from the registration, not the plan', () => {
  it('a self-host registers nothing and reports selfHosted', () => {
    expect(isManagedDeployment()).toBe(false)
    expect(payload('anything').selfHosted).toBe(true)
  })

  it('a hosted deployment registers a resolver', () => {
    registerEntitlementsResolver(() => UNLIMITED)
    expect(isManagedDeployment()).toBe(true)
    expect(payload('team').selfHosted).toBe(false)
  })

  it('no entitlement flag can stand in for it', () => {
    // A top-plan hosted tenant has the same flags as a self-host.
    const selfHost = payload('whatever')
    registerEntitlementsResolver(() => UNLIMITED) // a hosted tenant with everything
    const topPlan = payload('team')
    const levers = (p: Record<string, unknown>) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'selfHosted'))
    expect(levers(topPlan), 'the levers are identical in both deployments').toEqual(levers(selfHost))
    expect(topPlan.selfHosted, 'and only this field tells them apart').not.toBe(selfHost.selfHosted)
  })

  it('the response still carries every entitlement', () => {
    // The field is added alongside the entitlements.
    const keys = Object.keys(payload('free'))
    for (const lever of Object.keys(UNLIMITED)) expect(keys, `the response dropped ${lever}`).toContain(lever)
    expect(keys.length, 'exactly one field beyond the levers').toBe(Object.keys(UNLIMITED).length + 1)
  })
})
