// Read-only report on delegated sign-in settings: `pnpm --filter @wikistead/server connections:report`.
//
// Per workspace: who may manage connections without being an admin, which connections were edited
// after they were created, and which trust the provider's groups or email addresses. Prints ids only.
// A past edit cannot be told from a legitimate one, so this decides nothing and changes nothing.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { fgaClient, isTenantAdmin, resolveFgaReadOnly, runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { bootErrorTracking } from '@wikistead/hooks'
import { requireAdminUrl } from '../db/admin-url.js'

export interface ConnectionReportRow { slug: string; delegates: string[]; editedAfterCreation: string[]; trusting: string[] }

export async function connectionReport(sql: postgres.Sql, fga: OpenFgaClient): Promise<{ workspaces: number; rows: ConnectionReportRow[] }> {
  const tenants = await sql<{ id: string; slug: string }[]>`SELECT id, slug FROM tenants ORDER BY slug`
  const rows: ConnectionReportRow[] = []
  for (const t of tenants) {
    const res = await fga.listUsers({ object: { type: 'tenant', id: t.id }, relation: 'manage_connections', user_filters: [{ type: 'user' }] })
    const delegates: string[] = []
    for (const u of res.users) {
      const sub = u.object?.id
      if (sub && !(await isTenantAdmin(fga, sub, t.id))) delegates.push(sub)
    }
    const conns = await sql<{ id: string; edited: boolean; trusting: boolean }[]>`
      SELECT id, updated_at > created_at AS edited, (trust_groups OR trust_email) AS trusting
      FROM tenant_oidc WHERE tenant_id = ${t.id} ORDER BY sort, id`
    const row = {
      slug: t.slug, delegates: delegates.sort(),
      editedAfterCreation: conns.filter((c) => c.edited).map((c) => c.id),
      trusting: conns.filter((c) => c.trusting).map((c) => c.id),
    }
    if (row.delegates.length + row.editedAfterCreation.length + row.trusting.length > 0) rows.push(row)
  }
  return { workspaces: tenants.length, rows }
}

const isMain = process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
if (isMain) {
  await bootErrorTracking('job:connection-report')
  // The server finds its own store at boot, so a deployment's environment often does not name one.
  await resolveFgaReadOnly(process.env, { who: 'connections:report' })
  const sql = postgres(requireAdminUrl('the connection report'), { max: 1 })
  try {
    const report = await runInAuthzScope(SYSTEM_SCOPE, () => connectionReport(sql, fgaClient))
    if (report.workspaces === 0) throw new Error('read zero workspaces, which is a broken read and not a clean result')
    console.log(`connections:report: ${report.workspaces} workspace(s) read, ${report.rows.length} with something to list`)
    const list = (ids: string[]) => ids.join(' ') || 'none'
    for (const r of report.rows) {
      console.log(`${r.slug}`)
      console.log(`  manage connections without being admin: ${list(r.delegates)}`)
      console.log(`  connections edited after creation:      ${list(r.editedAfterCreation)}`)
      console.log(`  connections trusting groups or email:   ${list(r.trusting)}`)
    }
  } finally {
    await sql.end()
  }
}
