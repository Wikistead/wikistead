// FGA half of the default-role conversion: for every tenant with a `default_role_id`, write the role's
// tenant capabilities as member-wide `space_creator` / `api_key_issue` tuples, which the admin toggles
// read. Run after `fga:bootstrap`. Idempotent.
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'

const CAP_RELATION: Record<string, string> = { createSpaces: 'space_creator', issueApiKeys: 'api_key_issue' }

;(async () => {
  const apiUrl = process.env.OPENFGA_API_URL ?? 'http://localhost:8080'
  const storeId = process.env.OPENFGA_STORE_ID
  const modelId = process.env.OPENFGA_MODEL_ID
  if (!storeId) { console.error('OPENFGA_STORE_ID required'); process.exit(1) }
  const fga = new OpenFgaClient({ apiUrl, storeId, ...(modelId ? { authorizationModelId: modelId } : {}) })

  const sql = postgres(process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL!, { max: 1, onnotice: () => {} })
  // The column is dropped by a later migration, so this must run before that.
  const rows = await sql<{ tenant_id: string; capabilities: string[] }[]>`
    SELECT ts.tenant_id, r.capabilities
    FROM tenant_settings ts JOIN roles r ON r.id = ts.default_role_id
    WHERE ts.default_role_id IS NOT NULL`
  await sql.end()

  let written = 0
  for (const { tenant_id: tenantId, capabilities } of rows) {
    const wanted = (capabilities ?? []).map((c) => CAP_RELATION[c]).filter((r): r is string => !!r)
    if (wanted.length === 0) continue
    // Skip existing tuples, since OpenFGA rejects duplicate writes.
    // one user on one object, bounded by the type's relation count.
    const res = await (fga as any).read({ user: `tenant:${tenantId}#member`, object: `tenant:${tenantId}` })
    const have = new Set(((res.tuples ?? []) as { key?: { relation?: string } }[]).map((t) => t.key?.relation))
    const writes = wanted.filter((r) => !have.has(r)).map((relation) => ({
      user: `tenant:${tenantId}#member`, relation, object: `tenant:${tenantId}`,
    }))
    if (writes.length === 0) continue
    await fga.write({ writes }).catch((e: unknown) => { console.error(`write failed for ${tenantId}`, e); throw e })
    written += writes.length
    console.error(`tenant ${tenantId}: +${writes.length} member toggle(s) from the retired default role`)
  }
  console.error(`migrate-default-role-toggles: wrote ${written} tuple(s) across ${rows.length} tenant(s)`)
})().catch((e) => { console.error(e); process.exit(1) })
