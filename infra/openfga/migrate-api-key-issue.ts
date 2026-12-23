// Migration: move `tenant_settings.api_key_issue_policy` into the `api_key_issue` relation, per tenant:
//   'members' or NULL (default): write `api_key_issue@tenant:<id>#member`
//   'admins_only':               write nothing (admins pass via the model's `or admin`)
// Uses the member userset. `user:*` would match users of other tenants. Run after
// `fga:bootstrap` and before the column is dropped. Idempotent.
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'

;(async () => {
  const apiUrl = process.env.OPENFGA_API_URL ?? 'http://localhost:8080'
  const storeId = process.env.OPENFGA_STORE_ID
  const modelId = process.env.OPENFGA_MODEL_ID
  if (!storeId) { console.error('OPENFGA_STORE_ID required'); process.exit(1) }
  const fga = new OpenFgaClient({ apiUrl, storeId, ...(modelId ? { authorizationModelId: modelId } : {}) })

  const dbUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL!
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} })
  // LEFT JOIN: a tenant with no settings row reads as NULL, i.e. 'members'.
  const tenants = await sql<{ id: string; policy: string | null }[]>`
    SELECT t.id, ts.api_key_issue_policy AS policy
    FROM tenants t LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id`
  await sql.end()

  let wrote = 0
  for (const t of tenants) {
    if (t.policy === 'admins_only') { console.log(`tenant ${t.id}: policy=admins_only → no member tuple (admins only)`); continue }
    const tuple = { user: `tenant:${t.id}#member`, relation: 'api_key_issue', object: `tenant:${t.id}` }
    // one user on one object, bounded by the type's relation count.
    const { tuples } = await fga.read({ user: tuple.user, object: tuple.object })
    if ((tuples ?? []).some((x) => x.key?.relation === 'api_key_issue')) {
      console.log(`tenant ${t.id}: member tuple already present`)
      continue
    }
    await fga.write({ writes: [tuple] })
    wrote += 1
    console.log(`tenant ${t.id}: wrote api_key_issue@tenant#member (policy=${t.policy ?? 'NULL→members'})`)
  }
  console.log(`done — ${wrote} member tuple(s) written across ${tenants.length} tenant(s)`)
})().catch((err) => { console.error(err); process.exit(1) })
