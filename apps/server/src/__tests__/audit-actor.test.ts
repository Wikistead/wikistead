// Actions taken with an API key are audited as `api_key:<id>`. The key's owner is not recorded as the
// actor. Call sites keep writing `user:<sub>`, and audit/sink.ts substitutes it in one place.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes, createHash } from 'node:crypto'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { auditActor } from '../audit/sink.js'
import { runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { expectLedgerAtLeast } from './helpers/expect-ledger.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)

let app: FastifyInstance

async function key(): Promise<{ token: string; id: string }> {
  const prefix = randomBytes(6).toString('base64url')
  const plaintext = `wks_${prefix}_${randomBytes(24).toString('base64url')}`
  const [row] = await admin<{ id: string }[]>`
    INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope)
    VALUES (${T}, ${OWNER}, ${`auditkey-${STAMP}-${randomBytes(3).toString('hex')}`}, ${`wks_${prefix}`},
            ${createHash('sha256').update(plaintext).digest('hex')}, 'write')
    RETURNING id`
  return { token: plaintext, id: row!.id }
}

beforeAll(async () => { app = await buildApp(); await app.ready() }, 180_000)
afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${'auditkey-%'}`.catch(() => {})
  // Also clean up rows left behind by an earlier run that died half way.
  await admin`DELETE FROM role_definitions WHERE tenant_id = ${T} AND name LIKE ${'auditkey-%'}`.catch(() => {})
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('the derivation', () => {
  it('rewrites a member actor to the key, when the request came on one', () => {
    runInAuthzScope({ ...SYSTEM_SCOPE, restriction: null, apiKeyId: 'key-abc' }, () => {
      expect(auditActor('user:dev-user')).toBe('api_key:key-abc')
    })
  })

  it('leaves it alone when no key is in play', () => {
    runInAuthzScope({ restriction: null }, () => {
      expect(auditActor('user:dev-user'), 'a person acting is still the person').toBe('user:dev-user')
    })
    // Outside any scope too: background drains and sweeps write audit rows.
    expect(auditActor('user:dev-user')).toBe('user:dev-user')
  })

  it('never rewrites an actor that was not a member', () => {
    // `scim`, `system` and `operator:` are principals a key cannot act for.
    runInAuthzScope({ restriction: null, apiKeyId: 'key-abc' }, () => {
      for (const actor of ['scim', 'system', 'operator:ops-1']) {
        expect(auditActor(actor), `${actor} is not a member acting`).toBe(actor)
      }
    })
  })
})

describe('a real request writes the key into the ledger', () => {
  // `POST /admin/roles` audits through the shared `auditIfEntitled` and needs no fixture beyond a name.
  const made: string[] = []

  const createRole = (auth: string, name: string) => app.inject({
    method: 'POST', url: auth.startsWith('Bearer wks_') ? '/v1/admin/roles' : '/admin/roles',
    headers: { host: 'dev.localhost', authorization: auth, 'content-type': 'application/json' },
    payload: JSON.stringify({ name, scope: 'resource', capabilities: ['view'] }),
  })
  const rowsFor = (roleId: string) => admin<{ actor: string }[]>`
    SELECT actor FROM audit_outbox WHERE tenant_id = ${T} AND target = ${`role:${roleId}`}
    UNION ALL
    SELECT actor FROM audit_log WHERE tenant_id = ${T} AND target = ${`role:${roleId}`}`

  it('records api_key:<id> for an operation made with a key, not the owner', async () => {
    const { token, id } = await key()
    const res = await createRole(`Bearer ${token}`, `auditkey-bykey-${STAMP}`)
    expect(res.statusCode, res.body).toBe(201)
    const roleId = res.json<{ id: string }>().id
    made.push(roleId)

    const rows = await rowsFor(roleId)
    // Builds without an audit ledger enqueue nothing, and expectLedgerAtLeast checks for exactly zero there.
    await expectLedgerAtLeast(async () => rows.length, 1, 'the operation was audited (the tenant is audit-entitled)')
    for (const r of rows) {
      expect(r.actor, 'the key, not its owner').toBe(`api_key:${id}`)
      expect(r.actor).not.toContain(OWNER)
    }
  }, 120_000)

  it('records the person for the same operation made by a person', async () => {
    const res = await createRole('Bearer dev-token', `auditkey-byhuman-${STAMP}`)
    expect(res.statusCode, res.body).toBe(201)
    const roleId = res.json<{ id: string }>().id
    made.push(roleId)
    const rows = await rowsFor(roleId)
    await expectLedgerAtLeast(async () => rows.length, 1, 'the operation was audited')
    for (const r of rows) expect(r.actor, 'a person acting is the person').toBe(`user:${OWNER}`)
  }, 120_000)

  afterAll(async () => {
    for (const id of made) {
      await admin`DELETE FROM audit_outbox WHERE tenant_id = ${T} AND target = ${`role:${id}`}`.catch(() => {})
      await admin`DELETE FROM audit_log WHERE tenant_id = ${T} AND target = ${`role:${id}`}`.catch(() => {})
      await admin`DELETE FROM role_definitions WHERE tenant_id = ${T} AND id = ${id}`.catch(() => {})
    }
  }, 60_000)
})
