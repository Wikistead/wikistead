// Seats are reported only when billing is mounted and a Stripe key is set, whatever the plan says.
// Self-hosted `pro` tenants never have a seat quantity.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { registerSeatLimitResolver, resetSeatLimitResolver } from '@wikistead/entitlements'
import { registerBilling, resetBillingRegistration } from '../billing-sink.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let app: FastifyInstance
let pt: PrivateTenant
let withQuantity: PrivateTenant
const savedKey = process.env.STRIPE_SECRET_KEY

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, 'tbillseats', { plan: 'pro' })
  withQuantity = await privateTenant(admin, 'tbillseatsq', { plan: 'pro' })
  // Set before the first request: the app's tenant registry caches a resolved tenant for 30 seconds.
  await admin`UPDATE tenants SET seat_quantity = 3 WHERE id = ${withQuantity.id}`
}, 60_000)
afterEach(() => {
  resetBillingRegistration()
  if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedKey
})
afterAll(async () => {
  await pt.dispose()
  await withQuantity.dispose()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

const get = async () => (await app.inject({ method: 'GET', url: '/billing/usage', headers: pt.AUTH })).json()

describe('GET /billing/usage seats', () => {
  it('is null without billing, even for a pro-plan tenant', async () => {
    delete process.env.STRIPE_SECRET_KEY
    expect((await get()).seats).toBeNull()
  })

  it('is null when billing is mounted without a Stripe key', async () => {
    registerBilling()
    delete process.env.STRIPE_SECRET_KEY
    expect((await get()).seats).toBeNull()
  })

  it('reports the member count and a null seat quantity when none is recorded', async () => {
    registerBilling()
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    const seats = (await get()).seats
    expect(seats).toMatchObject({ billableMemberCount: 1, seatQuantity: null }) // dev-user, the private tenant's one member
  })

  it('reports a recorded seat quantity', async () => {
    registerBilling()
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
    const r = await app.inject({ method: 'GET', url: '/billing/usage', headers: withQuantity.AUTH })
    expect(r.json().seats).toMatchObject({ billableMemberCount: 1, seatQuantity: 3 })
  })

  // Free and Business have no subscription quantity, so the resolved cap and its source are reported.
  describe('resolved seat cap', () => {
    afterEach(() => resetSeatLimitResolver())
    const seatsFor = async (t: PrivateTenant) => {
      registerBilling()
      process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'
      return (await app.inject({ method: 'GET', url: '/billing/usage', headers: t.AUTH })).json().seats
    }
    // A stand-in for a per-seat resolver: pro buys seats (floor 1), everything else is table-capped or unlimited.
    const cloudLike = (tenant: { plan: string; seatQuantity: number | null }) =>
      tenant.plan === 'pro' ? (tenant.seatQuantity ?? 1) : tenant.plan === 'team' ? Infinity : 1

    it('is unlimited without a resolver', async () => {
      expect(await seatsFor(pt)).toMatchObject({ seatLimit: null, seatLimitSource: 'unlimited' })
    })
    it('uses the plan floor when no quantity is purchased', async () => {
      registerSeatLimitResolver(cloudLike)
      expect(await seatsFor(pt)).toMatchObject({ seatQuantity: null, seatLimit: 1, seatLimitSource: 'plan' })
    })
    it('uses the purchased quantity', async () => {
      registerSeatLimitResolver(cloudLike)
      expect(await seatsFor(withQuantity)).toMatchObject({ seatQuantity: 3, seatLimit: 3, seatLimitSource: 'subscription' })
    })
  })
})
