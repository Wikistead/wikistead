// `provisionNamespaceSchema` does not mirror foreign keys, so nothing cascades in a promoted tenant.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { namespaceSchema, provisionNamespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const T = `nsfk_${STAMP}`
const schema = namespaceSchema(T)
const VICTIM = `wlocal_nsfk-${STAMP}`
const ADMIN_SUB = 'dev-user'

let app: FastifyInstance

const tuples = [
  { user: `user:${ADMIN_SUB}`, relation: 'member', object: `tenant:${T}` },
  { user: `user:${ADMIN_SUB}`, relation: 'admin', object: `tenant:${T}` },
  { user: `user:${VICTIM}`, relation: 'member', object: `tenant:${T}` },
]

/** Rows live in the tenant's own schema once promoted, so the fixture reads name it explicitly. */
const factorsInSchema = async (): Promise<number> => {
  const rows = await admin.unsafe(
    `SELECT count(*)::int AS n FROM ${schema}.member_factors WHERE member_sub = $1`, [VICTIM],
  ) as unknown as { n: number }[]
  return rows[0]!.n
}

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${T}, ${T}, 'business', 'logical') ON CONFLICT (id) DO NOTHING`
  // seed while still logical, then promote, the lifecycle the driver supports (namespace.test.ts)
  await admin.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${T}, true)`
    await tx`INSERT INTO members (tenant_id, sub, role) VALUES (${T}, ${ADMIN_SUB}, 'admin')`
    await tx`INSERT INTO members (tenant_id, sub, role) VALUES (${T}, ${VICTIM}, 'member')`
    await tx`INSERT INTO member_factors (tenant_id, member_sub, kind, label) VALUES (${T}, ${VICTIM}, 'totp', 'phone')`
  })
  await provisionNamespaceSchema(T, admin)
  await promoteTenantToNamespace({ id: T, slug: T, plan: 'business', isolation: 'logical' } as Tenant, admin)
  await admin`UPDATE tenants SET isolation = 'namespace' WHERE id = ${T}`
  await writeTuples(fgaClient, tuples).catch(() => {})
  // A mention ledger row for the victim in the tenant schema, removed only by `removeMemberInTx`.
  const [vm] = await admin.unsafe(`SELECT id FROM ${schema}.members WHERE sub = $1`, [VICTIM]) as unknown as { id: string }[]
  await admin.unsafe(`INSERT INTO ${schema}.mention_notices (tenant_id, page_id, member_id) VALUES ($1, $2, $3)`, [T, `p-nsfk-${STAMP}`, vm!.id])
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, tuples).catch(() => {})
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
  await admin`DELETE FROM member_factors WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${T}`.catch(() => {})
  await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('a promoted tenant relies on the explicit delete', () => {
  it('the mirrored table has the columns but not the foreign key', async () => {
    // The case below relies on this: with no foreign key, only the explicit delete removes the rows.
    const [t] = await admin<{ n: string }[]>`
      SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = ${schema} AND table_name = 'member_factors'`
    expect(Number(t!.n), 'the table is mirrored into the tenant schema').toBe(1)
    const [fk] = await admin<{ n: string }[]>`
      SELECT count(*) AS n FROM information_schema.table_constraints
      WHERE table_schema = ${schema} AND table_name = 'member_factors' AND constraint_type = 'FOREIGN KEY'`
    expect(Number(fk!.n), 'foreign keys are not mirrored').toBe(0)
  }, 60_000)

  it('removing the member removes their factors', async () => {
    expect(await factorsInSchema(), 'the promoted tenant carries the factor').toBe(1)

    const res = await app.inject({
      method: 'DELETE', url: `/members/${encodeURIComponent(VICTIM)}`,
      headers: { host: `${T}.localhost`, authorization: 'Bearer dev-token' },
    })
    expect(res.statusCode, `the removal answered :: ${res.body}`).toBeLessThan(400)
    // Only the delete in `members.ts` does this.
    expect(await factorsInSchema(), 'a factor outlived its member in a namespaced tenant').toBe(0)
    // The body-mention ledger (keyed by members.id) goes with the member too.
    const [m] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${schema}.mention_notices WHERE tenant_id = $1`, [T]) as unknown as { n: number }[]
    expect(m!.n, 'a mention ledger row outlived its member in a namespaced tenant').toBe(0)
  }, 180_000)
})
