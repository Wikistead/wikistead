// Compare `page#parent` in OpenFGA with `pages.parent_id`, and repair the differences:
//   pnpm --filter @wikistead/server page-parents:repair            prints, changes nothing
//   pnpm --filter @wikistead/server page-parents:repair --apply    repairs
//
// Prints a count per class and page ids, no titles. Two classes are only ever reported: a page that is
// published to the web inside a private folder, and a page whose parent tuple names a page that no longer
// exists. For the second the folder's privacy marker went with it, so the data cannot say whether the page
// was private. When a stale parent is private the repair keeps the page private, so a page that someone
// meant to move out may need its marker cleared by hand. Safe to repeat.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { OpenFgaClient } from '@openfga/sdk'
import { fgaClient, readObjectTuples, resolveFgaReadOnly, runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { bootErrorTracking } from '@wikistead/hooks'
import { acquireTenantDb, pool, registry } from '../db/index.js'
import { isEffectivelyPrivate, lockPageRow, settlePageParent } from '../page-parent.js'

export const REPAIRED_CLASSES = ['staleParentPrivate', 'staleParent', 'missingParent'] as const
export const REPORTED_CLASSES = ['publicInsidePrivate', 'parentGone'] as const
export type ParentClass = (typeof REPAIRED_CLASSES)[number] | (typeof REPORTED_CLASSES)[number]
export interface ParentReport { workspaces: number; pages: number; found: Record<ParentClass, string[]> }

export async function repairPageParents(
  fga: OpenFgaClient,
  opts: { apply: boolean; tenantIds?: string[] },
): Promise<ParentReport> {
  const report: ParentReport = {
    workspaces: 0, pages: 0,
    found: { staleParentPrivate: [], staleParent: [], missingParent: [], publicInsidePrivate: [], parentGone: [] },
  }
  const ids = opts.tenantIds ?? (await pool<{ id: string }[]>`SELECT id FROM tenants ORDER BY id`).map((t) => t.id)
  for (const tenantId of ids) {
    const tenant = await registry.findById(tenantId)
    if (!tenant) continue
    const db = await acquireTenantDb(tenant)
    try {
      report.workspaces++
      const pages = await db.sql<{ id: string; parent_id: string | null }[]>`SELECT id, parent_id FROM pages ORDER BY id`
      const known = new Set(pages.map((p) => p.id))
      report.pages += pages.length
      for (const page of pages) {
        const tuples = await readObjectTuples(fga, `page:${page.id}`)
        const parents = tuples.filter((t) => t.relation === 'parent').map((t) => t.user.slice('page:'.length))
        const gone = parents.filter((p) => !known.has(p))
        const stale = parents.filter((p) => p !== page.parent_id && known.has(p))
        const missing = page.parent_id !== null && !parents.includes(page.parent_id)
        if (gone.length > 0) report.found.parentGone.push(page.id)
        let staleIsPrivate = false
        for (const p of stale) staleIsPrivate ||= await isEffectivelyPrivate(fga, p)
        if (stale.length > 0) report.found[staleIsPrivate ? 'staleParentPrivate' : 'staleParent'].push(page.id)
        else if (missing) report.found.missingParent.push(page.id)
        // Through the row's parent too, because its tuple may be the missing one.
        if (tuples.some((t) => t.relation === 'view_base' && t.user === 'user:*')
          && (await isEffectivelyPrivate(fga, page.id) || (page.parent_id !== null && await isEffectivelyPrivate(fga, page.parent_id)))) {
          report.found.publicInsidePrivate.push(page.id)
        }
        if (!opts.apply || (stale.length === 0 && !missing)) continue
        // The index entries are queued in the same transaction; the server's worker drains them.
        await db.tx(async (tx) => {
          const row = await lockPageRow(tx, page.id)
          if (!row) return
          await settlePageParent(tx, fga, {
            tenant: { id: tenant.id, plan: tenant.plan }, pageId: page.id, parentId: row.parent_id, actor: 'system:page-parents-repair', keep: gone,
          })
        })
      }
    } finally {
      await db.release()
    }
  }
  if (report.pages === 0) throw new Error('read zero pages, which is a broken read and not a clean result')
  return report
}

const LABELS: Record<ParentClass, string> = {
  staleParentPrivate: 'stale parent, still private (repair: keep private, copy grants, detach)',
  staleParent: 'stale parent, not private (repair: detach)',
  missingParent: 'missing parent (repair: add)',
  publicInsidePrivate: 'published to the web inside a private folder (report only)',
  parentGone: 'parent no longer exists (report only)',
}

const isMain = process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
if (isMain) {
  await bootErrorTracking('job:page-parents-repair')
  const apply = process.argv.includes('--apply')
  // The server finds its own store at boot, so a deployment's environment often does not name one.
  await resolveFgaReadOnly(process.env, { who: 'page-parents:repair' })
  try {
    const r = await runInAuthzScope(SYSTEM_SCOPE, () => repairPageParents(fgaClient, { apply }))
    console.log(`page-parents:repair: ${r.workspaces} workspace(s), ${r.pages} page(s) read. ${apply ? 'Repaired what is listed under "repair".' : 'Nothing was changed; run with --apply to repair.'}`)
    for (const c of [...REPAIRED_CLASSES, ...REPORTED_CLASSES]) console.log(`${LABELS[c]}: ${r.found[c].length}${r.found[c].length ? `\n  ${r.found[c].join('\n  ')}` : ''}`)
  } finally {
    await pool.end()
  }
}
