// Module state is per test file, so registering here does not leak.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { readableAdminSurfaces, ADMIN_SURFACES } from '../routes/admin-surfaces.js'
import { registerScim, resetScimRegistration, scimRegistered } from '../scim-sink.js'
import { fgaClient } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import type { Tenant } from '@wikistead/types'

const ADMIN = 'dev-user'
let tenant: Tenant

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))! as Tenant
}, 60_000)

afterEach(() => resetScimRegistration())
afterAll(async () => { await pool.end() }, 60_000)

describe('the SCIM surface appears only where SCIM is served', () => {
  it('lists scim as an admin surface', () => {
    expect(ADMIN_SURFACES.scim, 'admin only').toBe('admin')
  })

  it('hides the surface from an admin when SCIM is not registered', async () => {
    expect(scimRegistered()).toBe(false)
    const open = await readableAdminSurfaces(fgaClient, ADMIN, tenant.id)
    expect(open, 'no /scim/v2 routes').not.toContain('scim')
    expect(open).toContain('members')
  }, 60_000)

  it('offers the surface once SCIM is registered', async () => {
    registerScim()
    const open = await readableAdminSurfaces(fgaClient, ADMIN, tenant.id)
    expect(open).toContain('scim')
  }, 60_000)
})
