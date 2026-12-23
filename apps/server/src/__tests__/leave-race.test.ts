// Each round uses a fresh workspace with admins X and Y and a member M.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.setConfig({ testTimeout: 120_000 })
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { acquireTenantDb, registry } from '../db/index.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const PASSWORD = 'correct horse battery staple orchid'
const ROUNDS = 12

let app: FastifyInstance
const tenants: PrivateTenant[] = []

const asTenant = (p: PrivateTenant): Tenant => ({ id: p.id, slug: p.slug, plan: 'business', isolation: 'logical', seatQuantity: null })

interface Person { sub: string; identifier: string; name: string }
const person = (round: number, n: string): Person => ({ sub: `wlocal_leave-${round}-${n}-${STAMP}`, identifier: `pleaver-${round}-${n}-${STAMP}@mail.test`, name: `Person ${n} ${STAMP}` })

async function enrol(t: PrivateTenant, p: Person, role: 'member' | 'admin'): Promise<void> {
  const db = await acquireTenantDb(asTenant(t))
  try {
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: t.id, plan: 'business', seatQuantity: null }, { sub: p.sub, email: p.identifier, name: p.name }, role, 'invite', 'local'))
    await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                 VALUES (${t.id}, ${p.sub}, ${`${t.slug}-${p.identifier}`}, ${await hashPassword(PASSWORD)})`
  } finally { await db.release() }
}

async function signIn(t: PrivateTenant, p: Person): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/local/login', headers: { host: t.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, payload: { identifier: `${t.slug}-${p.identifier}`, password: PASSWORD } })
  expect(res.statusCode, `password sign-in: ${res.body}`).toBe(200)
  const raw = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'].join(';') : String(res.headers['set-cookie'] ?? '')
  const m = raw.match(new RegExp(`${SESSION_COOKIE}=[^;]+`))
  if (!m) throw new Error('no session cookie in response')
  return m[0]
}

beforeAll(async () => { app = await buildApp(); await app.ready() }, 60_000)

afterAll(async () => {
  for (const t of tenants) registry.forget(t as never)
  for (const t of tenants) await t.dispose().catch(() => {})
  await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('two administrators leaving at once', () => {
  it(`one leaves and the other gets sole_admin, ${ROUNDS} rounds`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const t = await privateTenant(admin, `tleaver${round}`)
      tenants.push(t)
      const X = person(round, 'x'), Y = person(round, 'y'), M = person(round, 'm')
      await enrol(t, X, 'admin'); await enrol(t, Y, 'admin'); await enrol(t, M, 'member')
      // dev-user is demoted so X and Y are exactly the two administrators.
      await admin`UPDATE members SET role = 'member' WHERE tenant_id = ${t.id} AND sub = 'dev-user'`
      await deleteTuples(fgaClient, [{ user: 'user:dev-user', relation: 'admin', object: `tenant:${t.id}` }]).catch(() => {})
      const [cx, cy] = await Promise.all([signIn(t, X), signIn(t, Y)])

      const leave = (cookie: string) => app.inject({ method: 'POST', url: '/me/leave', headers: { host: t.H.host, cookie } })
      const results = await Promise.all([leave(cx), leave(cy)])

      const codes = results.map((r) => r.statusCode).sort()
      expect(codes, `round ${round}: ${results.map((r) => r.statusCode + ' ' + r.body).join(' | ')}`).toEqual([204, 409])
      const refused = results.find((r) => r.statusCode === 409)!
      expect(refused.json().code, `round ${round}`).toBe('sole_admin')
      const admins = await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${t.id} AND role = 'admin' AND deactivated_at IS NULL`
      expect(admins.length, `round ${round}: one admin remains`).toBe(1)
    }
  })
})
