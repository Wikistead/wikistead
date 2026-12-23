// privateTenant().dispose() clears every tenant-scoped table (derived from the schema) or throws.
// Leftover rows would be reused by the next run with the same slug.
import { describe, it, expect, afterEach } from 'vitest'
import postgres from 'postgres'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)

let pt: PrivateTenant | undefined

afterEach(async () => {
  // Releases the tenant if an assertion throws before dispose().
  if (pt) await admin`DELETE FROM tenants WHERE id = ${pt.id}`.catch(() => {})
  pt = undefined
})

describe('privateTenant().dispose() clears every table the schema says is tenant-scoped', () => {
  it('removes spaces, pages, share_links and tenant_settings rows on dispose()', async () => {
    pt = await privateTenant(admin, `tdispose-${STAMP}`)
    const { id } = pt

    const [space] = await admin<{ id: string }[]>`
      INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${id}, 'Space')
      RETURNING id`
    const [page] = await admin<{ id: string }[]>`
      INSERT INTO pages (id, tenant_id, space_id, title)
      VALUES (gen_random_uuid()::text, ${id}, ${space.id}, 'Page')
      RETURNING id`
    await admin`
      INSERT INTO share_links (id, tenant_id, resource_type, resource_id, capability, created_by)
      VALUES (gen_random_uuid()::text, ${id}, 'page', ${page.id}, 'viewer', 'dev-user')`
    await admin`
      INSERT INTO tenant_settings (tenant_id, abuse_banned_words)
      VALUES (${id}, '{}')
      ON CONFLICT (tenant_id) DO NOTHING`

    await pt.dispose()
    const disposed = pt
    pt = undefined // disposed already, so afterEach must not try again

    const counts = await admin<{ table_name: string; n: number }[]>`
      SELECT 'spaces' AS table_name, count(*)::int AS n FROM spaces WHERE tenant_id = ${disposed.id}
      UNION ALL SELECT 'pages', count(*)::int FROM pages WHERE tenant_id = ${disposed.id}
      UNION ALL SELECT 'share_links', count(*)::int FROM share_links WHERE tenant_id = ${disposed.id}
      UNION ALL SELECT 'tenant_settings', count(*)::int FROM tenant_settings WHERE tenant_id = ${disposed.id}
      UNION ALL SELECT 'tenants', count(*)::int FROM tenants WHERE id = ${disposed.id}`
    for (const row of counts) expect(row.n, `${row.table_name} still has a row for the disposed tenant`).toBe(0)
  })
})
