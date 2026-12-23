// Migration: rewrite `tenant:<id>#space_creator@user:*` as `tenant:<id>#space_creator@tenant:<id>#member`.
// A typed wildcard matches every authenticated user, so a non-member could
// create and manage a space. Run after deploying the model that accepts `tenant#member`. It is idempotent
// and leaves tenants without the wildcard (admins-only) alone.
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
  const tenants = await sql<{ id: string }[]>`SELECT id FROM tenants ORDER BY created_at`
  await sql.end()

  let rewritten = 0
  for (const t of tenants) {
    const object = `tenant:${t.id}`
    const userset = { user: `${object}#member`, relation: 'space_creator', object }
    const wildcard = { user: 'user:*', relation: 'space_creator', object }

    const has = async (user: string) =>
      // one user on one object, bounded by the type's relation count.
      ((await fga.read({ user, object })).tuples ?? []).some((x) => x.key?.relation === 'space_creator')
    const hasUserset = await has(userset.user)
    const hasWildcard = await has(wildcard.user)

    if (!hasWildcard) {
      console.log(`tenant ${t.id}: ${hasUserset ? 'already grants its members' : 'admins only — nothing to rewrite'}`)
      continue
    }
    // Key off the wildcard. A crash between write and delete leaves both, and the
    // wildcard must still be removed on the next run. Write first so a crash never locks members out.
    if (!hasUserset) await fga.write({ writes: [userset] })
    await fga.write({ deletes: [wildcard] })
    rewritten += 1
    console.log(`tenant ${t.id}: space_creator now names its members, not user:*`)
  }
  console.log(`done — ${rewritten} of ${tenants.length} tenant(s) rewritten`)
})().catch((err) => { console.error(err); process.exit(1) })
