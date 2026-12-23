import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let pt: PrivateTenant

beforeAll(async () => { pt = await privateTenant(admin, 'tresidue') }, 60_000)
afterAll(async () => { await pt?.dispose(); await admin.end() }, 60_000)

/** Fixture setup: clear this tenant's row, then insert. */
async function fixtureSetup(tenantId: string, entityId: string): Promise<string> {
  await admin`DELETE FROM tenant_saml WHERE tenant_id = ${tenantId}`
  const [row] = await admin<{ id: string }[]>`
    INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
    VALUES (gen_random_uuid()::text, ${tenantId}, ${entityId}, ${`${entityId}/sso`}, 'enc', 'https://sp.example', 'https://sp.example/acs', true)
    RETURNING id`
  return row!.id
}

describe('leftovers from an interrupted run', () => {
  it('a leftover row from an interrupted run does not stop the next setup', async () => {
    // The leftover uses a different idp_entity_id, as if written by another fixture.
    await admin`
      INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
      VALUES (gen_random_uuid()::text, ${pt.id}, 'https://killed-run.example', 'https://killed-run.example/sso', 'enc', 'https://sp.example', 'https://sp.example/acs', true)`

    const id = await fixtureSetup(pt.id, 'https://next-run.example')
    const rows = await admin<{ id: string; idp_entity_id: string }[]>`
      SELECT id, idp_entity_id FROM tenant_saml WHERE tenant_id = ${pt.id}`
    expect(rows.map((r) => r.id), 'the next run holds the row').toEqual([id])
    expect(rows[0]!.idp_entity_id).toBe('https://next-run.example')
  }, 60_000)
})
