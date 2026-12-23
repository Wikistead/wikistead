// Count-only report: (A) confirmed attachments no published body, draft, revision, template or
// comment references, and (B) revision rows older than retention + 30 days. Nothing is deleted.
// Category A only sees attachments that still have a row. Blobs orphaned by an FK cascade are
// out of scope. Namespace tenants are read through acquireTenantDb, logical tenants in one batched
// `public` read that excludes namespace tenants' frozen rows (as storage-gc.ts does).
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { resolveEntitlements } from '@wikistead/entitlements'
import { pool, assertBypassesRls } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { decodeYdocContent } from '../ydoc-content.js'
import { readRevisionYdoc } from '../routes/revision-ydoc.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking } from '@wikistead/hooks'

// A substring match is enough here. Over-matching (e.g. example syntax in a code block) is the
// safe direction for an orphan detector. Ids are gen_random_uuid()::text, so [\w-]+ is complete.
export const ATTACHMENT_REF_RE = /wks-attachment:([\w-]+)/gi

export function extractRefs(text: string | null): Set<string> {
  const out = new Set<string>()
  if (!text) return out
  for (const m of text.matchAll(ATTACHMENT_REF_RE)) out.add(m[1]!)
  return out
}

// Noise reduction for a count that deletes nothing (e.g. a body moved between pages mid-scan).
// Anything that deletes needs a real mark/grace/delete scheme instead.
const DEFAULT_GRACE_SECONDS = 24 * 60 * 60

export const REFERENCE_SOURCES = ['publishedBody', 'liveDraft', 'revision', 'template', 'comment'] as const
export type ReferenceSource = (typeof REFERENCE_SOURCES)[number]

// postgres.js returns BIGINT as a string. size_bytes is cast to text in the SELECT and converted
// to a number once, in computeTenantOrphans.
interface RawAttachment { id: string; size_bytes: string | null; confirmed_at: Date | null }
interface RawPage { published_md: string | null; ydoc: Buffer | null }
interface RawRevision { ydoc: Buffer | null; ydoc_key: string | null; created_at: Date }
interface RawTemplate { body_md: string }
interface RawComment { body: string }

interface TenantRawData {
  attachments: RawAttachment[]
  pages: RawPage[]
  revisions: RawRevision[]
  templates: RawTemplate[]
  comments: RawComment[]
}

interface TenantOrphanInput {
  attachments: RawAttachment[]
  pages: RawPage[]
  revisionBodies: string[] // already decoded (decode happens after the tenant handle is released)
  templates: RawTemplate[]
  comments: RawComment[]
}

// Sanity checks on the source reads. Attachments FK to pages, so attachments with zero pages
// means a broken read. Revisions, templates and comments have no such link, so each gets a
// separate COUNT(*) that must agree with the body read (guards against a filter added to one only).
interface SourceProbe { revisions: number; templates: number; comments: number }

// Zero rows across every tenant cannot be told apart from a broken read (wrong database, RLS
// returning nothing), so the run refuses. Same rule as orphan-tuple-count.ts.
export function fleetWideZeroReadRefusal(tenantsTotal: number, totalRowsRead: number, subject: string): string | null {
  if (tenantsTotal > 0 && totalRowsRead === 0) {
    return `every ${subject} returned zero rows across every tenant — either the read is broken or this deployment has no data yet; the run cannot tell which`
  }
  return null
}

function computeTenantOrphans(
  data: TenantOrphanInput,
  opts: { graceSeconds: number; now: number; retentionPlusGraceMs: number },
): {
  orphanCandidates: { id: string; size_bytes: number | null }[]
  marginalOnlyKeeper: Record<ReferenceSource, number>
  retentionSplit: { withinRetention: number; pastRetention: number }
} {
  const refsBySource: Record<ReferenceSource, Set<string>> = {
    publishedBody: new Set(), liveDraft: new Set(), revision: new Set(), template: new Set(), comment: new Set(),
  }
  for (const p of data.pages) {
    for (const id of extractRefs(p.published_md)) refsBySource.publishedBody.add(id)
    // Decode every draft: has_unpublished_changes is not set on the import, template-seed and
    // draft-only paths, so gating on it would miss their references.
    for (const id of extractRefs(decodeYdocContent(p.ydoc))) refsBySource.liveDraft.add(id)
  }
  for (const r of data.revisionBodies) for (const id of extractRefs(r)) refsBySource.revision.add(id)
  for (const t of data.templates) for (const id of extractRefs(t.body_md)) refsBySource.template.add(id)
  for (const c of data.comments) for (const id of extractRefs(c.body)) refsBySource.comment.add(id)

  const marginalOnlyKeeper: Record<ReferenceSource, number> = {
    publishedBody: 0, liveDraft: 0, revision: 0, template: 0, comment: 0,
  }
  const orphanCandidates: { id: string; size_bytes: number | null }[] = []
  let withinRetention = 0, pastRetention = 0
  const graceMs = opts.graceSeconds * 1000
  for (const a of data.attachments) {
    const keepers = REFERENCE_SOURCES.filter((s) => refsBySource[s].has(a.id))
    if (keepers.length === 0) {
      // A recent upload may not have been inserted into the body yet.
      if (a.confirmed_at && opts.now - a.confirmed_at.getTime() < graceMs) continue
      orphanCandidates.push({ id: a.id, size_bytes: a.size_bytes == null ? null : Number(a.size_bytes) })
      const ageMs = a.confirmed_at ? opts.now - a.confirmed_at.getTime() : 0
      if (ageMs >= opts.retentionPlusGraceMs) pastRetention++
      else withinRetention++
    } else if (keepers.length === 1) {
      marginalOnlyKeeper[keepers[0]!]++
    }
  }
  return { orphanCandidates, marginalOnlyKeeper, retentionSplit: { withinRetention, pastRetention } }
}

export interface CategoryAReport {
  tenantsTotal: number
  tenantsDerived: number
  namespaceTenantsTotal: number
  namespaceTenantsDerived: number
  candidateCount: number
  candidateBytes: number
  marginalOnlyKeeper: Record<ReferenceSource, number>
  retentionSplit: { withinRetention: number; pastRetention: number }
  refused: string[] // human-readable reasons. Non-empty means "do not trust the numbers above"
}

export interface CategoryBReport {
  tenantsTotal: number
  tenantsDerived: number
  namespaceTenantsTotal: number
  namespaceTenantsDerived: number
  pastRetentionCount: number
  refused: string[]
}

type TenantRow = { id: string; slug: string; isolation: string; plan: string }

async function listTenants(): Promise<TenantRow[]> {
  // `plan` is the effective plan (a plan grant included), the one retention resolves from.
  const rows = await pool<({ id: string; slug: string; isolation: string } & TenantPlanRow)[]>`SELECT id, slug, isolation, ${pool(TENANT_PLAN_COLUMNS)} FROM tenants`
  return rows.map((r) => ({ id: r.id, slug: r.slug, isolation: r.isolation, plan: resolveTenantPlan(r).plan }))
}

// Logical tenants: one batched `public` read per source, excluding namespace tenants' frozen
// rows, grouped by tenant_id. Returns raw rows for the caller to decode.
async function readLogicalBatch(adminSql: postgres.Sql, namespaceTenantIds: string[]): Promise<{
  byTenant: Map<string, TenantRawData & { revisionRows: RawRevision[] }>
  probeByTenant: Map<string, SourceProbe>
}> {
  const exclude = namespaceTenantIds.length > 0
    ? adminSql`AND tenant_id NOT IN ${adminSql(namespaceTenantIds)}`
    : adminSql``
  const attachments = await adminSql<(RawAttachment & { tenant_id: string })[]>`
    SELECT id, tenant_id, size_bytes::text, confirmed_at FROM attachments WHERE status = 'confirmed' ${exclude}`
  const pages = await adminSql<(RawPage & { tenant_id: string })[]>`
    SELECT tenant_id, published_md, ydoc FROM pages WHERE true ${exclude}`
  const revisions = await adminSql<(RawRevision & { tenant_id: string })[]>`
    SELECT tenant_id, ydoc, ydoc_key, created_at FROM revisions WHERE true ${exclude}`
  const templates = await adminSql<(RawTemplate & { tenant_id: string })[]>`
    SELECT tenant_id, body_md FROM templates WHERE true ${exclude}`
  const comments = await adminSql<(RawComment & { tenant_id: string })[]>`
    SELECT tenant_id, body FROM comments WHERE true ${exclude}`
  // Independent COUNT(*) per source with the same filter (see SourceProbe).
  const [revProbe, tmplProbe, cmtProbe] = await Promise.all([
    adminSql<{ tenant_id: string; n: string }[]>`SELECT tenant_id, count(*)::text AS n FROM revisions WHERE true ${exclude} GROUP BY tenant_id`,
    adminSql<{ tenant_id: string; n: string }[]>`SELECT tenant_id, count(*)::text AS n FROM templates WHERE true ${exclude} GROUP BY tenant_id`,
    adminSql<{ tenant_id: string; n: string }[]>`SELECT tenant_id, count(*)::text AS n FROM comments WHERE true ${exclude} GROUP BY tenant_id`,
  ])

  const byTenant = new Map<string, TenantRawData & { revisionRows: RawRevision[] }>()
  const get = (id: string) => {
    let e = byTenant.get(id)
    if (!e) { e = { attachments: [], pages: [], revisionRows: [], revisions: [], templates: [], comments: [] } as unknown as TenantRawData & { revisionRows: RawRevision[] }; byTenant.set(id, e) }
    return e
  }
  for (const a of attachments) get(a.tenant_id).attachments.push(a)
  for (const p of pages) get(p.tenant_id).pages.push(p)
  for (const r of revisions) get(r.tenant_id).revisionRows.push(r)
  for (const t of templates) get(t.tenant_id).templates.push(t)
  for (const c of comments) get(c.tenant_id).comments.push(c)

  const probeByTenant = new Map<string, SourceProbe>()
  const toMap = (rows: { tenant_id: string; n: string }[]) => new Map(rows.map((r) => [r.tenant_id, Number(r.n)]))
  const revMap = toMap(revProbe), tmplMap = toMap(tmplProbe), cmtMap = toMap(cmtProbe)
  const allIds = new Set([...revMap.keys(), ...tmplMap.keys(), ...cmtMap.keys(), ...byTenant.keys()])
  for (const id of allIds) probeByTenant.set(id, { revisions: revMap.get(id) ?? 0, templates: tmplMap.get(id) ?? 0, comments: cmtMap.get(id) ?? 0 })

  return { byTenant, probeByTenant }
}

async function readNamespaceTenant(tenant: Tenant): Promise<{ data: TenantRawData & { revisionRows: RawRevision[] }; probe: SourceProbe }> {
  const db = await acquireTenantDb(tenant)
  try {
    const attachments = await db.sql<RawAttachment[]>`SELECT id, size_bytes::text, confirmed_at FROM attachments WHERE status = 'confirmed'`
    const pages = await db.sql<RawPage[]>`SELECT published_md, ydoc FROM pages`
    const revisionRows = await db.sql<RawRevision[]>`SELECT ydoc, ydoc_key, created_at FROM revisions`
    const templates = await db.sql<RawTemplate[]>`SELECT body_md FROM templates`
    const comments = await db.sql<RawComment[]>`SELECT body FROM comments`
    const [[revProbe], [tmplProbe], [cmtProbe]] = await Promise.all([
      db.sql<{ n: string }[]>`SELECT count(*)::text AS n FROM revisions`,
      db.sql<{ n: string }[]>`SELECT count(*)::text AS n FROM templates`,
      db.sql<{ n: string }[]>`SELECT count(*)::text AS n FROM comments`,
    ])
    return {
      data: { attachments, pages, revisionRows, revisions: [], templates, comments },
      probe: { revisions: Number(revProbe!.n), templates: Number(tmplProbe!.n), comments: Number(cmtProbe!.n) },
    }
  } finally {
    await db.release()
  }
}

// Runs after the tenant connection is released, since it is dominated by S3 round trips.
// Errors are left uncaught: a missing blob aborts the run. Skipping it would drop that revision's
// references. `revisions:gc` does not repair a dangling ydoc_key, so it will not fix this.
async function decodeRevisionBodies(storage: StorageDriver, rows: RawRevision[]): Promise<string[]> {
  const out: string[] = []
  for (const r of rows) {
    const bytes = await readRevisionYdoc(storage, r)
    out.push(decodeYdocContent(bytes))
  }
  return out
}

function checkProbe(tenantId: string, attachmentCount: number, pageCount: number, probe: SourceProbe, mainCounts: { revisions: number; templates: number; comments: number }, refused: string[]): void {
  if (attachmentCount > 0 && pageCount === 0) {
    refused.push(`tenant ${tenantId}: ${attachmentCount} confirmed attachment(s) but 0 pages read — every attachment's page_id is FK'd to pages, so this is a broken read, not an empty tenant`)
  }
  if (probe.revisions !== mainCounts.revisions) refused.push(`tenant ${tenantId}: revisions probe count (${probe.revisions}) disagrees with the body read (${mainCounts.revisions})`)
  if (probe.templates !== mainCounts.templates) refused.push(`tenant ${tenantId}: templates probe count (${probe.templates}) disagrees with the body read (${mainCounts.templates})`)
  if (probe.comments !== mainCounts.comments) refused.push(`tenant ${tenantId}: comments probe count (${probe.comments}) disagrees with the body read (${mainCounts.comments})`)
}

export async function countCategoryA(
  adminSql: postgres.Sql,
  storage: StorageDriver,
  opts: { graceSeconds?: number; now?: number } = {},
): Promise<CategoryAReport> {
  await assertBypassesRls(adminSql)
  const graceSeconds = opts.graceSeconds ?? DEFAULT_GRACE_SECONDS
  const now = opts.now ?? Date.now()
  const tenants = await listTenants()
  const refused: string[] = []
  if (tenants.length === 0) refused.push('the tenant registry answered zero tenants — a broken read, not an empty deployment')
  const nsTenants = tenants.filter((t) => t.isolation === 'namespace')
  const namespaceTenantIds = nsTenants.map((t) => t.id)

  const { byTenant: logicalByTenant, probeByTenant: logicalProbes } = await readLogicalBatch(adminSql, namespaceTenantIds)

  let candidateCount = 0, candidateBytes = 0
  let withinRetention = 0, pastRetention = 0
  const marginalOnlyKeeper: Record<ReferenceSource, number> = { publishedBody: 0, liveDraft: 0, revision: 0, template: 0, comment: 0 }
  let derived = 0
  let nsDerived = 0
  let totalRowsRead = 0 // across all tenants and sources, for fleetWideZeroReadRefusal

  const logicalTenants = tenants.filter((t) => t.isolation !== 'namespace')
  for (const t of logicalTenants) {
    const raw = logicalByTenant.get(t.id) ?? { attachments: [], pages: [], revisionRows: [], revisions: [], templates: [], comments: [] }
    const probe = logicalProbes.get(t.id) ?? { revisions: 0, templates: 0, comments: 0 }
    checkProbe(t.id, raw.attachments.length, raw.pages.length, probe, { revisions: raw.revisionRows.length, templates: raw.templates.length, comments: raw.comments.length }, refused)
    totalRowsRead += raw.attachments.length + raw.pages.length + raw.revisionRows.length + raw.templates.length + raw.comments.length
    const revisionBodies = await decodeRevisionBodies(storage, raw.revisionRows)
    const retentionMs = (resolveEntitlements(t.plan).historyRetentionDays + 30) * 24 * 60 * 60 * 1000
    const result = computeTenantOrphans({ ...raw, revisionBodies } as unknown as TenantOrphanInput, {
      graceSeconds, now, retentionPlusGraceMs: Number.isFinite(retentionMs) ? retentionMs : Infinity,
    })
    candidateCount += result.orphanCandidates.length
    candidateBytes += result.orphanCandidates.reduce((s, c) => s + (c.size_bytes ?? 0), 0)
    withinRetention += result.retentionSplit.withinRetention
    pastRetention += result.retentionSplit.pastRetention
    for (const s of REFERENCE_SOURCES) marginalOnlyKeeper[s] += result.marginalOnlyKeeper[s]
    derived++
  }

  for (const t of nsTenants) {
    const tenant = { id: t.id, slug: t.slug, isolation: t.isolation, plan: t.plan } as unknown as Tenant
    const { data: raw, probe } = await readNamespaceTenant(tenant)
    checkProbe(t.id, raw.attachments.length, raw.pages.length, probe, { revisions: raw.revisionRows.length, templates: raw.templates.length, comments: raw.comments.length }, refused)
    totalRowsRead += raw.attachments.length + raw.pages.length + raw.revisionRows.length + raw.templates.length + raw.comments.length
    const revisionBodies = await decodeRevisionBodies(storage, raw.revisionRows)
    const retentionMs = (resolveEntitlements(t.plan).historyRetentionDays + 30) * 24 * 60 * 60 * 1000
    const result = computeTenantOrphans({ ...raw, revisionBodies } as unknown as TenantOrphanInput, {
      graceSeconds, now, retentionPlusGraceMs: Number.isFinite(retentionMs) ? retentionMs : Infinity,
    })
    candidateCount += result.orphanCandidates.length
    candidateBytes += result.orphanCandidates.reduce((s, c) => s + (c.size_bytes ?? 0), 0)
    withinRetention += result.retentionSplit.withinRetention
    pastRetention += result.retentionSplit.pastRetention
    for (const s of REFERENCE_SOURCES) marginalOnlyKeeper[s] += result.marginalOnlyKeeper[s]
    derived++
    nsDerived++
  }

  if (derived !== tenants.length) refused.push(`derived ${derived} of ${tenants.length} tenants — the run covered less than the registry`)
  if (nsDerived !== nsTenants.length) refused.push(`derived ${nsDerived} of ${nsTenants.length} namespace-promoted tenants — every ns_* schema must be covered`)
  const fleetRefusal = fleetWideZeroReadRefusal(tenants.length, totalRowsRead, 'source read')
  if (fleetRefusal) refused.push(fleetRefusal)

  return {
    tenantsTotal: tenants.length, tenantsDerived: derived,
    namespaceTenantsTotal: nsTenants.length, namespaceTenantsDerived: nsDerived,
    candidateCount, candidateBytes, marginalOnlyKeeper,
    retentionSplit: { withinRetention, pastRetention }, refused,
  }
}

export async function countCategoryB(adminSql: postgres.Sql): Promise<CategoryBReport> {
  await assertBypassesRls(adminSql)
  const tenants = await listTenants()
  const refused: string[] = []
  if (tenants.length === 0) refused.push('the tenant registry answered zero tenants — a broken read, not an empty deployment')
  const nsTenants = tenants.filter((t) => t.isolation === 'namespace')
  const namespaceTenantIds = nsTenants.map((t) => t.id)

  let pastRetentionCount = 0
  let derived = 0, nsDerived = 0
  let totalRevisionsRead = 0 // across all tenants, for fleetWideZeroReadRefusal

  // Logical tenants: one batched query, then each tenant's own plan threshold applied in JS.
  const logicalTenants = tenants.filter((t) => t.isolation !== 'namespace')
  const excludeNs = namespaceTenantIds.length > 0 ? adminSql`AND tenant_id NOT IN ${adminSql(namespaceTenantIds)}` : adminSql``
  const revisionAges = await adminSql<{ tenant_id: string; created_at: Date }[]>`
    SELECT tenant_id, created_at FROM revisions WHERE true ${excludeNs}`
  totalRevisionsRead += revisionAges.length
  const byTenant = new Map<string, Date[]>()
  for (const r of revisionAges) {
    const list = byTenant.get(r.tenant_id) ?? []
    list.push(r.created_at)
    byTenant.set(r.tenant_id, list)
  }
  const now = Date.now()
  for (const t of logicalTenants) {
    const retentionDays = resolveEntitlements(t.plan).historyRetentionDays
    if (Number.isFinite(retentionDays)) {
      const thresholdMs = now - (retentionDays + 30) * 24 * 60 * 60 * 1000
      const ages = byTenant.get(t.id) ?? []
      pastRetentionCount += ages.filter((d) => d.getTime() < thresholdMs).length
    } // Infinity retention → always zero: auto-clean is deliberately a near-no-op on paid plans.
    derived++
  }

  for (const t of nsTenants) {
    const tenant = { id: t.id, slug: t.slug, isolation: t.isolation, plan: t.plan } as unknown as Tenant
    const db = await acquireTenantDb(tenant)
    try {
      const [totalRow] = await db.sql<{ n: string }[]>`SELECT count(*)::text AS n FROM revisions`
      totalRevisionsRead += Number(totalRow!.n)
      const retentionDays = resolveEntitlements(t.plan).historyRetentionDays
      if (Number.isFinite(retentionDays)) {
        const threshold = new Date(now - (retentionDays + 30) * 24 * 60 * 60 * 1000)
        const [row] = await db.sql<{ n: string }[]>`SELECT count(*)::text AS n FROM revisions WHERE created_at < ${threshold}`
        pastRetentionCount += Number(row!.n)
      }
      derived++
      nsDerived++
    } finally {
      await db.release()
    }
  }

  if (derived !== tenants.length) refused.push(`derived ${derived} of ${tenants.length} tenants — the run covered less than the registry`)
  if (nsDerived !== nsTenants.length) refused.push(`derived ${nsDerived} of ${nsTenants.length} namespace-promoted tenants — every ns_* schema must be covered`)
  // Revisions have no FK sanity check like Category A's, so the fleet-wide check is the only one.
  const fleetRefusal = fleetWideZeroReadRefusal(tenants.length, totalRevisionsRead, 'tenant\'s revision read')
  if (fleetRefusal) refused.push(fleetRefusal)

  return {
    tenantsTotal: tenants.length, tenantsDerived: derived,
    namespaceTenantsTotal: nsTenants.length, namespaceTenantsDerived: nsDerived,
    pastRetentionCount, refused,
  }
}

// Not realpath-safe. The shared is-main-module helper sits outside the server image's build context.
const isMain = process.argv[1]?.endsWith('attachment-orphan-count.ts') || process.argv[1]?.endsWith('attachment-orphan-count.js')
if (isMain) {
  await bootErrorTracking('job:attachment-orphan-count') // before anything the run can fail on
  // The batched reads need a connection that bypasses RLS; `pool` is the app role and is only
  // used for the tenant registry read.
  const adminPool = postgres(requireAdminUrl('attachment-orphan-count'))
  const storage = new LogicalStorageDriver()
  try {
    const a = await countCategoryA(adminPool, storage)
    console.log(`attachment-orphan-count — Category A: attachments with no live row still referencing them`)
    console.log(`  ${a.tenantsDerived}/${a.tenantsTotal} tenant(s) derived (${a.namespaceTenantsDerived}/${a.namespaceTenantsTotal} namespace-promoted)`)
    console.log(`  candidates: ${a.candidateCount} (${a.candidateBytes} bytes)`)
    console.log(`  of which past retention+30 days (attachment upload date basis): ${a.retentionSplit.pastRetention}; within: ${a.retentionSplit.withinRetention}`)
    console.log(`  marginal only-keeper (would become a candidate if this source alone were removed):`)
    for (const s of REFERENCE_SOURCES) console.log(`    ${s}: ${a.marginalOnlyKeeper[s]}`)

    const b = await countCategoryB(adminPool)
    console.log(`attachment-orphan-count — Category B: revision rows already past retention+30 days`)
    console.log(`  ${b.tenantsDerived}/${b.tenantsTotal} tenant(s) derived (${b.namespaceTenantsDerived}/${b.namespaceTenantsTotal} namespace-promoted)`)
    console.log(`  count: ${b.pastRetentionCount} (no byte total)`)

    const refused = [...a.refused, ...b.refused]
    if (refused.length > 0) {
      console.error('attachment-orphan-count failed; the numbers above are not reliable:')
      for (const r of refused) console.error(`  - ${r}`)
      process.exit(1)
    }
  } finally {
    await adminPool.end()
    await pool.end()
  }
}
