import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes, createHash } from 'node:crypto'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { verifyApiKey } from '../api-key-auth.js'
import { isNarrowedKey } from '@wikistead/hooks'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)

let app: FastifyInstance

async function mint(cols: {
  capabilities?: string[] | null
  spaces?: string[] | null
  model?: 1 | 2
  permissions?: Record<string, string> | null
}): Promise<string> {
  const prefix = randomBytes(6).toString('base64url')
  const plaintext = `wks_${prefix}_${randomBytes(24).toString('base64url')}`
  await admin`
    INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope,
                          capabilities, space_ids, permission_model, permissions)
    VALUES (${T}, ${OWNER}, ${`permmatrix-${STAMP}-${randomBytes(3).toString('hex')}`}, ${`wks_${prefix}`},
            ${createHash('sha256').update(plaintext).digest('hex')}, 'write',
            ${cols.capabilities ?? null}, ${cols.spaces ?? null}, ${cols.model ?? 1},
            ${cols.permissions ? JSON.stringify(cols.permissions) : null})`
  return plaintext
}

beforeAll(async () => { app = await buildApp(); await app.ready() }, 180_000)
afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${'permmatrix-%'}`.catch(() => {})
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('a key that carries only a matrix is narrowed', () => {
  it('the predicate reports it as narrowed', () => {
    expect(isNarrowedKey({ permissions: { pages: 'read' } }), 'a matrix confines').toBe(true)
    expect(isNarrowedKey({ permissions: {} }), 'an empty matrix still confines').toBe(true)
    expect(isNarrowedKey({}), 'and a key with none of the three is not narrowed').toBe(false)
    expect(isNarrowedKey({ capabilities: ['view'] })).toBe(true)
    expect(isNarrowedKey({ spaces: ['demo_space'] })).toBe(true)
  })

  it('the principal built by the request path carries the matrix', async () => {
    // `verifyApiKey` selects columns by name, so a missed `permissions` column would read as unnarrowed.
    const token = await mint({ model: 2, permissions: { pages: 'read' } })
    const result = await verifyApiKey(token, T)
    expect(result, 'the key verifies').toBeTruthy()
    const principal = result as { permissionModel?: number; permissions?: Record<string, string> }
    expect(principal.permissionModel, 'permission model').toBe(2)
    expect(principal.permissions, 'matrix').toEqual({ pages: 'read' })
    expect(isNarrowedKey(principal as never), 'narrowed').toBe(true)
  }, 120_000)

  it('an unmarked key is v1 and unnarrowed, exactly as before', async () => {
    const result = await verifyApiKey(await mint({}), T)
    const principal = result as { permissionModel?: number; permissions?: unknown; capabilities?: unknown }
    expect(principal.permissionModel, 'the default is the reading that changes nothing').toBe(1)
    expect(principal.permissions).toBeUndefined()
    expect(isNarrowedKey(principal as never)).toBe(false)
  }, 120_000)

  it('a matrix-only key is denied by default, not given its owner’s rights', async () => {
    // `GET /members` is off the v1 route table: a confined key gets 403, an unconfined one 200.
    const confined = await mint({ model: 2, permissions: { pages: 'read' } })
    const res = await app.inject({
      method: 'GET', url: '/v1/members',
      headers: { host: 'dev.localhost', authorization: `Bearer ${confined}` },
    })
    expect(res.statusCode, `a matrix-only key is confined: ${res.body}`).toBe(403)
    expect(res.json<{ code?: string }>().code).toBe('narrowed_key')

    const open = await mint({})
    const control = await app.inject({
      method: 'GET', url: '/v1/members',
      headers: { host: 'dev.localhost', authorization: `Bearer ${open}` },
    })
    expect(control.statusCode, `the unnarrowed key is not refused: ${control.body}`)
      .not.toBe(403)
  }, 120_000)

  it('a matrix-only key cannot mint a credential', async () => {
    const token = await mint({ model: 2, permissions: { pages: 'read' } })
    const res = await app.inject({
      method: 'POST', url: '/v1/api-keys',
      headers: { host: 'dev.localhost', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: `escalate-${STAMP}` }),
    })
    expect(res.statusCode, res.body).toBe(403)
    expect(res.json<{ error: string }>().error).toBe('this API key may not issue credentials')
  }, 120_000)
})
