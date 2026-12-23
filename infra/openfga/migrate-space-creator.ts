// Retired migration: wrote `tenant_settings.space_creation_policy` as a `space_creator@user:*` tuple
// ('members' or no row writes it, 'admins' writes nothing). The current model rejects that tuple, so
// this fails against it. Use migrate-space-creator-userset.ts instead. Kept for reference.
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
  const tenants = await sql<{ id: string; policy: string | null }[]>`
    SELECT t.id, ts.space_creation_policy AS policy
    FROM tenants t LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id`
  await sql.end()

  let wrote = 0
  for (const t of tenants) {
    if (t.policy === 'admins') { console.log(`tenant ${t.id}: policy=admins → no wildcard (admins only)`); continue }
    const tuple = { user: 'user:*', relation: 'space_creator', object: `tenant:${t.id}` }
    // one user on one object, bounded by the type's relation count.
    const { tuples } = await fga.read({ user: tuple.user, object: tuple.object })
    if ((tuples ?? []).some((x) => x.key?.relation === 'space_creator')) {
      console.log(`tenant ${t.id}: wildcard already present`)
      continue
    }
    await fga.write({ writes: [tuple] })
    wrote += 1
    console.log(`tenant ${t.id}: wrote space_creator wildcard`)
  }
  console.log(`done — ${wrote} wildcard tuple(s) written across ${tenants.length} tenant(s)`)
})().catch((err) => { console.error(err); process.exit(1) })
