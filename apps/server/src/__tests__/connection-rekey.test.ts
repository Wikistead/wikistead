import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { subjectPrefixFor, MAX_OIDC_CONNECTIONS } from '../routes/admin-connections.js'
import { applyConnectionSupersession, supersessionMismatch } from '../auth/connection-rekey.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)

let app: FastifyInstance
let tenant: PrivateTenant
let db: TenantDb

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = await privateTenant(admin, `trekey-${STAMP}`)
  db = await acquireTenantDb({ id: tenant.id, slug: tenant.slug, plan: 'business', isolation: 'logical' } as Tenant)
}, 60_000)

afterAll(async () => {
  await db?.release()
  await tenant?.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 60_000)

const makeConnection = async (opts: { issuer?: string; clientId?: string } = {}): Promise<{ id: string; prefix: string }> => {
  const id = randomUUID()
  const prefix = subjectPrefixFor(id)
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, subject_prefix)
              VALUES (${id}, ${tenant.id}, ${opts.issuer ?? 'https://idp.trekey.test'}, ${opts.clientId ?? 'client-rekey'},
                      'https://trekey.test/auth/callback', TRUE, ${prefix})`
  return { id, prefix }
}
const linkRows = async (connId: string) =>
  admin<{ external_subject: string; member_sub: string }[]>`
    SELECT external_subject, member_sub FROM member_identities WHERE connection_id = ${connId}`
const cleanupConn = async (...ids: string[]) => {
  for (const id of ids) {
    await admin`DELETE FROM member_identities WHERE connection_id = ${id}`.catch(() => {})
    await admin`DELETE FROM tenant_oidc WHERE id = ${id}`.catch(() => {})
  }
}
const cleanupMembers = async (...subs: string[]) => {
  await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ANY(${subs})`.catch(() => {})
}

describe('the constraint on which pairs may be declared', () => {
  it('refuses a re-key across different issuers, and writes nothing', async () => {
    const oldConn = await makeConnection({ issuer: 'https://idp-a.trekey.test' })
    const newConn = await makeConnection({ issuer: 'https://idp-b.trekey.test' })
    const sub = `${oldConn.prefix}x1`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@trekey.test`}, 'member')`
    try {
      await expect(applyConnectionSupersession(db, { id: tenant.id, plan: 'business' }, 'dev-user', newConn.id, oldConn.id))
        .rejects.toMatchObject({ statusCode: 409, code: 'issuer_mismatch' })
      expect(await linkRows(newConn.id)).toHaveLength(0)
    } finally {
      await cleanupMembers(sub)
      await cleanupConn(oldConn.id, newConn.id)
    }
  }, 30_000)

  it('refuses a re-key with the same issuer but a different client_id', async () => {
    const oldConn = await makeConnection({ issuer: 'https://idp-c.trekey.test', clientId: 'client-old' })
    const newConn = await makeConnection({ issuer: 'https://idp-c.trekey.test', clientId: 'client-new' })
    expect(supersessionMismatch(
      { id: newConn.id, issuer: 'https://idp-c.trekey.test', client_id: 'client-new', subject_prefix: newConn.prefix },
      { id: oldConn.id, issuer: 'https://idp-c.trekey.test', client_id: 'client-old', subject_prefix: oldConn.prefix },
    ), 'issuer matches, but the predicate still refuses on client_id alone').toBe('client_id_mismatch')
    const sub = `${oldConn.prefix}x2`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@trekey.test`}, 'member')`
    try {
      await expect(applyConnectionSupersession(db, { id: tenant.id, plan: 'business' }, 'dev-user', newConn.id, oldConn.id))
        .rejects.toMatchObject({ statusCode: 409, code: 'client_id_mismatch' })
      expect(await linkRows(newConn.id)).toHaveLength(0)
    } finally {
      await cleanupMembers(sub)
      await cleanupConn(oldConn.id, newConn.id)
    }
  }, 30_000)
})

describe('checked at declaration and again at apply', () => {
  it('refuses at apply when the old connection changed after declaration', async () => {
    const oldConn = await makeConnection({ issuer: 'https://idp-d.trekey.test' })
    const newConn = await makeConnection({ issuer: 'https://idp-d.trekey.test' }) // matches at declare time
    const sub = `${oldConn.prefix}x3`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@trekey.test`}, 'member')`
    try {
      await expect(applyConnectionSupersession(db, { id: tenant.id, plan: 'business' }, 'dev-user', newConn.id, oldConn.id, {
        beforeApply: async () => {
          // the old connection's issuer changes between the two checks
          await admin`UPDATE tenant_oidc SET issuer = 'https://idp-d-edited.trekey.test' WHERE id = ${oldConn.id}`
        },
      })).rejects.toMatchObject({ statusCode: 409, code: 'issuer_mismatch' })
      expect(await linkRows(newConn.id), 'nothing written').toHaveLength(0)
    } finally {
      await cleanupMembers(sub)
      await cleanupConn(oldConn.id, newConn.id)
    }
  }, 30_000)
})

describe('the connection cap names re-key as the reason', () => {
  it('refuses a 21st connection with a message that mentions re-key', async () => {
    const made: string[] = []
    try {
      for (let i = 0; i < MAX_OIDC_CONNECTIONS - 1; i++) made.push((await makeConnection()).id)
      // the 20th is allowed
      const ok = await app.inject({
        method: 'POST', url: '/admin/connections', headers: tenant.H,
        payload: { issuer: 'https://idp-cap.trekey.test', clientId: 'cap-19', label: 'cap-19', enabled: false },
      })
      expect(ok.statusCode, ok.body).toBe(201)
      made.push((ok.json() as { id: string }).id)

      const refused = await app.inject({
        method: 'POST', url: '/admin/connections', headers: tenant.H,
        payload: { issuer: 'https://idp-cap.trekey.test', clientId: 'cap-20', label: 'cap-20', enabled: false },
      })
      expect(refused.statusCode, refused.body).toBe(409)
      const body = refused.json() as { code: string; message: string }
      expect(body.code).toBe('connection_limit_reached')
      expect(body.message.toLowerCase(), 'mentions re-key').toContain('re-key')
    } finally {
      await cleanupConn(...made)
    }
  }, 30_000)
})

describe('only subs with the old connection\'s prefix are linked', () => {
  it('leaves an unrelated raw sub unlinked', async () => {
    const oldConn = await makeConnection({ issuer: 'https://idp-e.trekey.test' })
    const newConn = await makeConnection({ issuer: 'https://idp-e.trekey.test' })
    const carrierSub = `${oldConn.prefix}x4`
    const rawSub = `trekey-scim-raw-${STAMP}` // no wc<conn8>_ prefix, like a SCIM or legacy sub
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${carrierSub}, ${`${carrierSub}@trekey.test`}, 'member')`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${rawSub}, ${`${rawSub}@trekey.test`}, 'member')`
    try {
      const result = await applyConnectionSupersession(db, { id: tenant.id, plan: 'business' }, 'dev-user', newConn.id, oldConn.id)
      expect(result.linksWritten).toBe(1)
      const rows = await linkRows(newConn.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.member_sub).toBe(carrierSub)

      // without the prefix filter the raw sub would be selected too
      const widened = await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${tenant.id} AND sub = ANY(${[carrierSub, rawSub]})`
      expect(widened.map((r) => r.sub).sort(), 'both subs exist').toEqual([carrierSub, rawSub].sort())
    } finally {
      await cleanupMembers(carrierSub, rawSub)
      await cleanupConn(oldConn.id, newConn.id)
    }
  }, 30_000)
})

describe('a subject collision on the new connection', () => {
  it('refuses and writes nothing when the target subject is taken by an emailless member', async () => {
    const oldConn = await makeConnection({ issuer: 'https://idp-f.trekey.test' })
    const newConn = await makeConnection({ issuer: 'https://idp-f.trekey.test' })
    const clashingX = 'x-clash'
    const harmlessCarrier = `${oldConn.prefix}x-harmless`
    const oldSub = `${oldConn.prefix}${clashingX}`
    const alreadySeated = `${newConn.prefix}${clashingX}` // collision case: the new connection minted this already
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${oldSub}, NULL, 'member')` // emailless, see the describe title
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${alreadySeated}, NULL, 'member')`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${harmlessCarrier}, ${`${harmlessCarrier}@trekey.test`}, 'member')`
    try {
      await expect(applyConnectionSupersession(db, { id: tenant.id, plan: 'business' }, 'dev-user', newConn.id, oldConn.id))
        .rejects.toMatchObject({
          statusCode: 409, code: 'supersession_collision',
          collisions: [{ oldSub, otherSub: alreadySeated }],
        })
      // all-or-nothing: the non-colliding member is not linked either
      expect(await linkRows(newConn.id), 'nothing written').toHaveLength(0)
    } finally {
      await cleanupMembers(oldSub, alreadySeated, harmlessCarrier)
      await cleanupConn(oldConn.id, newConn.id)
    }
  }, 30_000)
})
