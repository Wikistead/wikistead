// Migration: revoke API keys owned by people who are not members of the key's tenant. Such keys could
// be created before key issuance required membership, and they outlive that fix. Run once. It is idempotent
// and prints every revocation. `--dry-run` reports without writing.
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'

;(async () => {
  const apiUrl = process.env.OPENFGA_API_URL ?? 'http://localhost:8080'
  const storeId = process.env.OPENFGA_STORE_ID
  const modelId = process.env.OPENFGA_MODEL_ID
  if (!storeId) { console.error('OPENFGA_STORE_ID required'); process.exit(1) }
  const fga = new OpenFgaClient({ apiUrl, storeId, ...(modelId ? { authorizationModelId: modelId } : {}) })

  // DATABASE_ADMIN_URL only: `api_keys` has forced RLS, so the app role would see zero rows and
  // report a clean sweep.
  const dbUrl = process.env.DATABASE_ADMIN_URL
  if (!dbUrl) { console.error('DATABASE_ADMIN_URL required (the sweep is cross-tenant; the app role cannot see past RLS)'); process.exit(1) }
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} })
  const dryRun = process.argv.includes('--dry-run')

  // Make sure the role bypasses RLS before trusting an empty result.
  const [{ rls_bypassed: bypasses }] = await sql<{ rls_bypassed: boolean }[]>`
    SELECT (rolbypassrls OR rolsuper) AS rls_bypassed FROM pg_roles WHERE rolname = current_user`
  if (!bypasses) {
    console.error(`refusing to run: ${'current_user'} does not bypass RLS, so "no non-member keys" would be meaningless`)
    process.exit(1)
  }

  const keys = await sql<{ id: string; tenant_id: string; owner_user_id: string; name: string }[]>`
    SELECT id, tenant_id, owner_user_id, name FROM api_keys WHERE revoked_at IS NULL ORDER BY tenant_id, created_at`

  const membership = new Map<string, boolean>()
  const isMember = async (tenantId: string, sub: string): Promise<boolean> => {
    const cacheKey = `${tenantId} :: ${sub}`
    const hit = membership.get(cacheKey)
    if (hit !== undefined) return hit
    const { allowed } = await fga.check({ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` })
    membership.set(cacheKey, !!allowed)
    return !!allowed
  }

  let revoked = 0
  for (const key of keys) {
    if (await isMember(key.tenant_id, key.owner_user_id)) continue
    console.log(`tenant ${key.tenant_id}: key ${key.id} ("${key.name}") is owned by ${key.owner_user_id}, who is not a member${dryRun ? ' — DRY RUN' : ''}`)
    if (dryRun) { revoked += 1; continue }
    await sql`UPDATE api_keys SET revoked_at = now() WHERE id = ${key.id} AND tenant_id = ${key.tenant_id} AND revoked_at IS NULL`
    revoked += 1
  }

  console.log(`done — ${revoked} of ${keys.length} active key(s) ${dryRun ? 'would be ' : ''}revoked`)
  await sql.end()
})().catch((err) => { console.error(err); process.exit(1) })
