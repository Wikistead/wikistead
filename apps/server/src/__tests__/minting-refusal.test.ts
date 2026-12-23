// Assertions check the message, because deny-by-default also answers 403 with `code: 'narrowed_key'`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes, createHash } from 'node:crypto'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const MINTING = 'this API key may not issue credentials'

let app: FastifyInstance

async function narrowedKey(capabilities: string[] | null, spaces: string[] | null = null): Promise<string> {
  const prefix = randomBytes(6).toString('base64url')
  const plaintext = `wks_${prefix}_${randomBytes(24).toString('base64url')}`
  await admin`
    INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope, capabilities, space_ids)
    VALUES (${T}, ${OWNER}, ${`minting-${STAMP}-${randomBytes(3).toString('hex')}`}, ${`wks_${prefix}`},
            ${createHash('sha256').update(plaintext).digest('hex')}, 'write', ${capabilities}, ${spaces})`
  return plaintext
}

const call = (token: string, method: 'GET' | 'POST' | 'DELETE', url: string) =>
  app.inject({ method, url: `/v1${url}`, headers: { host: 'dev.localhost', authorization: `Bearer ${token}` } })

beforeAll(async () => { app = await buildApp(); await app.ready() }, 180_000)
afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${'minting-%'}`.catch(() => {})
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('listing share links is refused to narrowed keys as a credential read', () => {
  // `isNarrowedKey` answers on either dimension, so test both.
  for (const [how, make] of [
    ['narrowed by capability', () => narrowedKey(['view', 'edit', 'publish', 'delete', 'comment', 'manage'])],
    ['narrowed by space only', () => narrowedKey(null, ['demo_space'])],
  ] as const) {
    it(`${how} gets the minting refusal on the page listing`, async () => {
      const res = await call(await make(), 'GET', '/pages/any-page/share-links')
      expect(res.statusCode, res.body).toBe(403)
      // Check the message: deny-by-default would also answer 403.
      expect(res.json<{ error: string }>().error).toBe(MINTING)
    }, 120_000)

    it(`${how} gets the minting refusal on the space listing`, async () => {
      const res = await call(await make(), 'GET', '/spaces/demo_space/share-links')
      expect(res.statusCode, res.body).toBe(403)
      expect(res.json<{ error: string }>().error).toBe(MINTING)
    }, 120_000)

    it(`${how} gets the minting refusal when revoking a link`, async () => {
      // Revocation is refused like minting, as with `DELETE /api-keys/:id`.
      const res = await call(await make(), 'DELETE', '/share-links/any-link')
      expect(res.statusCode, res.body).toBe(403)
      expect(res.json<{ error: string }>().error).toBe(MINTING)
    }, 120_000)
  }

  it('an ordinary page read takes the ordinary path', async () => {
    // Rules out refusing everything with one message.
    const res = await call(await narrowedKey(['view']), 'GET', '/pages/any-page')
    expect(res.json<{ error?: string }>().error, res.body).not.toBe(MINTING)
  }, 120_000)

  it('an unnarrowed key is not affected', async () => {
    // `app.ts` checks `isNarrowedKey` first.
    const res = await call(await narrowedKey(null, null), 'GET', '/spaces/demo_space/share-links')
    expect(res.json<{ error?: string }>().error, res.body).not.toBe(MINTING)
  }, 120_000)
})
