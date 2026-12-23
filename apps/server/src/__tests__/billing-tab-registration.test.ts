// Module state is per vitest file, so toggling the real registrar does not affect other suites.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { readableAdminSurfaces, ADMIN_SURFACES } from '../routes/admin-surfaces.js'
import { registerBilling, resetBillingRegistration, billingRegistered } from '../billing-sink.js'
import { fgaClient } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import type { Tenant } from '@wikistead/types'

const ADMIN = 'dev-user'
let tenant: Tenant

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))! as Tenant
}, 60_000)

afterEach(() => resetBillingRegistration())
afterAll(async () => { await pool.end() }, 60_000)

describe('usage and billing tabs are mutually exclusive', () => {
  it('gates both surfaces with manage_billing', () => {
    // Admins hold manage_billing implicitly.
    expect(ADMIN_SURFACES.usage, 'usage gated by manage_billing').toBe('manage_billing')
    expect(ADMIN_SURFACES.billing, 'billing gated by manage_billing').toBe('manage_billing')
  })

  it('shows usage but not billing when billing is not registered', async () => {
    expect(billingRegistered()).toBe(false)
    const open = await readableAdminSurfaces(fgaClient, ADMIN, tenant.id)
    expect(open, 'no billing without Stripe routes').not.toContain('billing')
    expect(open, 'usage shown instead').toContain('usage')
    expect(open).toContain('members')
  }, 60_000)

  it('shows billing and hides usage when billing is registered', async () => {
    registerBilling()
    const open = await readableAdminSurfaces(fgaClient, ADMIN, tenant.id)
    expect(open).toContain('billing')
    expect(open, 'usage hidden').not.toContain('usage')
  }, 60_000)
})
