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
  pt = await privateTenant(admin, 'billing-customer', { plan: 'free' })
}, 60_000)
afterEach(() => {
  resetBillingRegistration()
  if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedKey
})
afterAll(async () => {
  await pt.dispose(); await app.close(); await admin.end(); await pool.end()
}, 60_000)

const status = async () => (await app.inject({ method: 'GET', url: '/billing/status', headers: pt.AUTH })).json()

describe('GET /billing/status: billingCustomer', () => {
  it('is null without billing', async () => {
    delete process.env.STRIPE_SECRET_KEY
    expect(await status()).toMatchObject({ billingEnabled: false, billingCustomer: null })
  })

  it('is false when the workspace has no customer yet', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    const asked: string[] = []
    registerBilling({ customerExists: async (tenantId) => { asked.push(tenantId); return false } })
    expect(await status()).toMatchObject({ billingEnabled: true, billingCustomer: false })
    expect(asked).toEqual([pt.id])
  })

  it('is true when a customer exists', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    registerBilling({ customerExists: async () => true })
    expect(await status()).toMatchObject({ billingEnabled: true, billingCustomer: true })
  })

  it('is null when the provider throws or none is registered', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    registerBilling({ customerExists: async () => { throw new Error('boom') } })
    expect(await status()).toMatchObject({ billingEnabled: true, billingCustomer: null })
    resetBillingRegistration()
    registerBilling()
    expect(await status()).toMatchObject({ billingEnabled: true, billingCustomer: null })
  })
})
