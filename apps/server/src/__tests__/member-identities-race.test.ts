// The loser of the race must get `identity_taken`. A raw unique violation would become a 500.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { linkMemberIdentity } from '../auth/member-identities.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const SUB_X = `identity-race-x-${STAMP}`
const SUB_Y = `identity-race-y-${STAMP}`

let db: TenantDb

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  for (const sub of [SUB_X, SUB_Y]) {
    await admin`INSERT INTO members (tenant_id, sub, email, display_name, role)
      VALUES (${TENANT}, ${sub}, ${`${sub}@x.test`}, 'Race Member', 'member')
      ON CONFLICT (tenant_id, sub) DO NOTHING`
  }
}, 30_000)

afterAll(async () => {
  await admin`DELETE FROM members WHERE sub IN (${SUB_X}, ${SUB_Y})`.catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('linkMemberIdentity under concurrent calls', () => {
  it('resolves both calls when a member races itself, with one row and no raw postgres error', async () => {
    const connectionId = `identity-race-conn-same-${STAMP}`
    const externalSubject = `identity-race-ext-same-${STAMP}`
    const results = await Promise.allSettled([
      linkMemberIdentity(db, TENANT, connectionId, externalSubject, SUB_X, { skip: 'test fixture' }),
      linkMemberIdentity(db, TENANT, connectionId, externalSubject, SUB_X, { skip: 'test fixture' }),
    ])
    for (const r of results) {
      expect(r.status, `neither call may reject: ${JSON.stringify(r)}`).toBe('fulfilled')
    }
    const rows = await admin<{ member_sub: string }[]>`
      SELECT member_sub FROM member_identities WHERE tenant_id = ${TENANT} AND connection_id = ${connectionId} AND external_subject = ${externalSubject}`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.member_sub).toBe(SUB_X)
  })

  it('gives the loser identity_taken when two members race for one identity', async () => {
    const connectionId = `identity-race-conn-diff-${STAMP}`
    const externalSubject = `identity-race-ext-diff-${STAMP}`
    const results = await Promise.allSettled([
      linkMemberIdentity(db, TENANT, connectionId, externalSubject, SUB_X, { skip: 'test fixture' }),
      linkMemberIdentity(db, TENANT, connectionId, externalSubject, SUB_Y, { skip: 'test fixture' }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
    expect(fulfilled, 'exactly one of the two racers wins').toHaveLength(1)
    expect(rejected, 'exactly one of the two racers loses').toHaveLength(1)
    expect(rejected[0]!.reason, 'the loser is the documented 409, never a raw postgres error').toMatchObject({
      statusCode: 409,
      code: 'identity_taken',
    })
    const rows = await admin<{ member_sub: string }[]>`
      SELECT member_sub FROM member_identities WHERE tenant_id = ${TENANT} AND connection_id = ${connectionId} AND external_subject = ${externalSubject}`
    expect(rows, 'exactly one row holds the identity, not two').toHaveLength(1)
  })
})
