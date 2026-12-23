// Reads the real `Set-Cookie` header, which also catches a call site that drops an argument.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const SLUG = 'cookiesecure'
const TENANT = `tenant_${SLUG}`
const HOST = `${SLUG}.localhost`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const PASSWORD = 'a-perfectly-fine-passphrase-cookie'
const SUB = `wlocal_${SLUG}`
const IDENTIFIER = `${SLUG}@e2e.test`

let app: FastifyInstance
let db: TenantDb
let pt: PrivateTenant

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  pt = await privateTenant(adminPool, SLUG, { plan: 'business' })
  db = await acquireTenantDb(asTenant(TENANT))
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub: SUB, email: IDENTIFIER }, 'member', 'invite', 'local'))
  await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
               VALUES (${TENANT}, ${SUB}, ${IDENTIFIER}, ${await hashPassword(PASSWORD)})`
  await db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, true)
               ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = true`
}, 120_000)

afterAll(async () => {
  await adminPool`DELETE FROM local_credentials WHERE member_sub = ${SUB}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE sub = ${SUB}`.catch(() => {})
  await deleteTuples(fgaClient, [{ user: `user:${SUB}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
  await pt.dispose().catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

const login = (extraHeaders: Record<string, string> = {}) => app.inject({
  method: 'POST', url: '/auth/local/login',
  headers: { host: HOST, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...extraHeaders },
  payload: { identifier: IDENTIFIER, password: PASSWORD },
})

describe('Set-Cookie Secure attribute', () => {
  it('sets Secure only when x-forwarded-proto is https', async () => {
    const plain = await login()
    expect(plain.statusCode, plain.body).toBe(200)
    const plainCookie = plain.cookies.find((c) => c.name === 'wks_sess')
    expect(plainCookie, 'session cookie expected').toBeTruthy()
    expect(plainCookie!.secure, 'plain HTTP should not set Secure (browsers drop the cookie)').not.toBe(true)

    const https = await login({ 'x-forwarded-proto': 'https' })
    expect(https.statusCode, https.body).toBe(200)
    const httpsCookie = https.cookies.find((c) => c.name === 'wks_sess')
    expect(httpsCookie, 'session cookie expected').toBeTruthy()
    expect(httpsCookie!.secure, 'Secure expected behind a TLS proxy').toBe(true)
  }, 120_000)
})
