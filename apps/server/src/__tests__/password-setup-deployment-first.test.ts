// Deployment facts are checked first and get their own codes. Facts about the member share one code, so
// responses reveal nothing about which member was picked.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
// no content-type: this POST carries no body, and Fastify refuses an empty one when json is declared
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

// One member per member-side refusal cause, plus one with nothing wrong.
const OK = `setupaddr-ok-${STAMP}`            // has an address of their own, no collision
const NO_EMAIL = `setupaddr-noaddr-${STAMP}`  // person-side: no sign-in name to bind to
const CLASHED = `setupaddr-clash-${STAMP}`    // person-side: the address is somebody ELSE's credential
const OTHER = `setupaddr-other-${STAMP}`      // the somebody else
const emailOf = (sub: string) => `${sub}@e2e.test`

let app: FastifyInstance
let db: TenantDb
let savedBaseUrl: string | undefined

const setLocalLogin = (on: boolean) =>
  db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, ${on})
         ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}`

const setup = (sub: string) => app.inject({ method: 'POST', url: `/members/${sub}/password-setup`, headers: H })

/** The deployment has no address at all: no verified custom domain, and nothing to compose one from. */
const withNoAddress = async <T>(run: () => Promise<T>): Promise<T> => {
  delete process.env.WKS_PUBLIC_BASE_URL
  try { return await run() } finally {
    if (savedBaseUrl === undefined) delete process.env.WKS_PUBLIC_BASE_URL
    else process.env.WKS_PUBLIC_BASE_URL = savedBaseUrl
  }
}

const resetTokens = async (sub: string): Promise<number> =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM password_resets WHERE member_sub = ${sub}`)[0]!.n)

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  savedBaseUrl = process.env.WKS_PUBLIC_BASE_URL
  await setLocalLogin(true)
  for (const [sub, email] of [[OK, emailOf(OK)], [NO_EMAIL, null], [CLASHED, emailOf(CLASHED)], [OTHER, emailOf(CLASHED)]] as const) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${sub}, ${email}, 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
  }
  // OTHER owns CLASHED's address as a sign-in name, so CLASHED cannot bind to it.
  await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
              VALUES (${TENANT}, ${OTHER}, ${emailOf(CLASHED)}, 'x') ON CONFLICT DO NOTHING`
  // The verified-domain arm has to be empty too, or WKS_PUBLIC_BASE_URL is not the only address.
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${TENANT}`
}, 180_000)

afterAll(async () => {
  if (savedBaseUrl !== undefined) process.env.WKS_PUBLIC_BASE_URL = savedBaseUrl
  await setLocalLogin(false).catch(() => {})
  for (const sub of [OK, NO_EMAIL, CLASHED, OTHER]) {
    await admin`DELETE FROM local_credentials WHERE member_sub = ${sub}`.catch(() => {})
    await admin`DELETE FROM password_resets WHERE member_sub = ${sub}`.catch(() => {})
    await admin`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
  }
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 60_000)

describe('the deployment check runs before any member check', () => {
  it('without an address, every member gets the same answer', async () => {
    const [mintable, personRefused] = await withNoAddress(async () => [await setup(OK), await setup(NO_EMAIL)] as const)

    expect(mintable.statusCode, 'the mintable member').toBe(400)
    expect(personRefused.statusCode, 'the member with a person-side reason').toBe(400)
    expect(mintable.json().code).toBe('deployment_has_no_address')
    expect(
      personRefused.json().code,
      'a member-side refusal must not show while the deployment has no address',
    ).toBe('deployment_has_no_address')
    expect(personRefused.body, 'byte-identical, not merely the same code').toBe(mintable.body)
  })

  it('no reset token is left when the deployment has no address', async () => {
    const before = await resetTokens(OK)
    await withNoAddress(() => setup(OK))
    expect(
      await resetTokens(OK),
      'no live token after a refused setup',
    ).toBe(before)
  })
})

describe('member-side causes share one answer', () => {
  it('same status, code and body for every member-side cause', async () => {
    // The member has no address, or their address is someone else's sign-in name.
    const noOwnAddress = await setup(NO_EMAIL)
    const collision = await setup(CLASHED)

    for (const [name, res] of [['no address of their own', noOwnAddress], ['identifier collision', collision]] as const) {
      expect(res.statusCode, `${name}: status`).toBe(400)
      expect(res.json().code, `${name}: code`).toBe('password_setup_unavailable')
    }
    expect(collision.body, 'a collision and no-own-address are indistinguishable').toBe(noOwnAddress.body)
  })

  it('the deployment cause has its own code', async () => {
    const named = await withNoAddress(() => setup(OK))
    const uniform = await setup(NO_EMAIL)
    expect(named.json().code).toBe('deployment_has_no_address')
    expect(uniform.json().code).toBe('password_setup_unavailable')
    expect(named.json().code, 'codes differ').not.toBe(uniform.json().code)
  })
})

// "Password sign-in is off" is a tenant setting, so it gets the local-invite code `local_login_disabled`
// and is checked before the address and member checks.
describe('sign-in off is reported before every other check', () => {
  it('sign-in off has its own code', async () => {
    await setLocalLogin(false)
    try {
      const loginOff = await setup(OK)
      expect(loginOff.statusCode).toBe(400)
      expect(loginOff.json().code, 'same code as the local invite').toBe('local_login_disabled')
      expect(loginOff.json().code).not.toBe('password_setup_unavailable')
      expect(loginOff.json().code).not.toBe('deployment_has_no_address')
    } finally {
      await setLocalLogin(true)
    }
  })

  it('runs before the deployment address check', async () => {
    await setLocalLogin(false)
    try {
      const [mintable, addressLess] = await withNoAddress(async () => [await setup(OK), await setup(OK)] as const)
      expect(mintable.json().code).toBe('local_login_disabled')
      expect(addressLess.json().code, 'the tenant setting is checked before the address').toBe('local_login_disabled')
      expect(addressLess.body).toBe(mintable.body)
    } finally {
      await setLocalLogin(true)
    }
  })

  it('runs before the member checks', async () => {
    await setLocalLogin(false)
    try {
      const mintable = await setup(OK)
      const personRefused = await setup(NO_EMAIL)
      expect(mintable.json().code).toBe('local_login_disabled')
      expect(personRefused.json().code, 'no member-side refusal while sign-in is off').toBe('local_login_disabled')
      expect(personRefused.body).toBe(mintable.body)
    } finally {
      await setLocalLogin(true)
    }
  })
})
