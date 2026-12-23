// provisionTenant accepts a `wacct_` admin only with `accountAdmin: true` and
// PLATFORM_OIDC_SUBJECT_NAMESPACE=wacct_. Core code must never opt in, as it lacks the account creation caps.
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { fgaClient } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { provisionTenant } from '../auth/provisioning.js'

const STAMP = Date.now().toString(36)
let seq = 0
const slug = () => `acctadmin-${STAMP}-${++seq}`
const accountSub = () => `wacct_${randomUUID()}`
const prev = process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE
afterEach(() => { if (prev === undefined) delete process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE; else process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = prev })

describe('provisionTenant and an account admin', () => {
  it('refuses a wacct_ admin without the opt-in, even on a declaring deployment', async () => {
    process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
    await expect(provisionTenant(fgaClient, { slug: slug(), admin: { sub: accountSub() } })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('refuses it with the opt-in where the namespace is not declared (self-host)', async () => {
    delete process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE
    await expect(provisionTenant(fgaClient, { slug: slug(), admin: { sub: accountSub() }, accountAdmin: true })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('keeps refusing the other reserved prefixes and a malformed account subject with the opt-in', async () => {
    process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
    for (const sub of [`wlocal_${randomUUID()}`, `wc0123abcd_${randomUUID()}`, 'wacct_not-a-uuid', `wacct_${randomUUID()}x`]) {
      await expect(provisionTenant(fgaClient, { slug: slug(), admin: { sub }, accountAdmin: true }), sub).rejects.toMatchObject({ statusCode: 400 })
    }
  })

  it('seats it with both, as the only admin', async () => {
    process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
    const sub = accountSub()
    const { tenantId } = await provisionTenant(fgaClient, { slug: slug(), admin: { sub }, accountAdmin: true })
    const rows = await pool.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`
      return tx<{ sub: string; role: string }[]>`SELECT sub, role FROM members WHERE tenant_id = ${tenantId}`
    })
    expect(rows).toEqual([{ sub, role: 'admin' }])
  })
})
