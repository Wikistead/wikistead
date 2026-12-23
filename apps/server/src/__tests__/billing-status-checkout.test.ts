import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { registerBilling, resetBillingRegistration } from '../billing-sink.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let app: FastifyInstance
let pt: PrivateTenant
const savedKey = process.env.STRIPE_SECRET_KEY

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, 'tbillstatus', { plan: 'free' })
}, 60_000)
afterEach(() => {
  resetBillingRegistration()
  if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedKey
})
afterAll(async () => {
  await pt.dispose(); await app.close(); await admin.end(); await pool.end()
}, 60_000)

const status = async () => (await app.inject({ method: 'GET', url: '/billing/status', headers: pt.AUTH })).json()
const OPTIONS = { intervals: ['month', 'year'] as Array<'month' | 'year'>, trialDays: 14 }

describe('GET /billing/status: checkout', () => {
  it('is null when no billing is registered', async () => {
    delete process.env.STRIPE_SECRET_KEY
    expect(await status()).toMatchObject({ billingEnabled: false, checkout: null })
  })

  it('returns the provider\'s answer for this workspace when billing is keyed', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    const asked: string[] = []
    registerBilling({ checkoutOptions: async (tenantId) => { asked.push(tenantId); return OPTIONS } })
    expect(await status()).toMatchObject({ billingEnabled: true, checkout: OPTIONS })
    expect(asked).toEqual([pt.id])
  })

  it('does not ask the provider when billing has no key', async () => {
    delete process.env.STRIPE_SECRET_KEY
    let asked = 0
    registerBilling({ checkoutOptions: async () => { asked++; return OPTIONS } })
    expect(await status()).toMatchObject({ billingEnabled: false, checkout: null })
    expect(asked).toBe(0)
  })

  it('returns null when the provider throws, and the status still answers', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    registerBilling({ checkoutOptions: async () => { throw new Error('boom') } })
    expect(await status()).toMatchObject({ billingEnabled: true, checkout: null })
  })

  it('returns null when billing is registered without a provider', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    registerBilling()
    expect(await status()).toMatchObject({ billingEnabled: true, checkout: null })
  })
})
