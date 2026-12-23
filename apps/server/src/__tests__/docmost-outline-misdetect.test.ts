// Without a dialect these exports would be read as a vault and their internal links would break.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { importArchive, type ImportReport } from '../import/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'

let db: TenantDb
let dispose: () => Promise<void>
let TENANT: string
let SPACE: string

const deps = () => ({ db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() })
const run = (files: Record<string, Uint8Array>): Promise<ImportReport> =>
  importArchive(deps(), zipSync(files), { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' })

async function fresh(): Promise<void> {
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT}`
}

async function bodyOf(title: string): Promise<string> {
  const Y = await import('yjs')
  const [row] = await db.sql<{ ydoc: Buffer }[]>`
    SELECT ydoc FROM pages WHERE tenant_id = ${TENANT} AND title = ${title}`
  expect(row, `page "${title}" was created`).toBeTruthy()
  const doc = new Y.Doc()
  Y.applyUpdate(doc, new Uint8Array(row!.ydoc))
  return doc.getText('content').toString()
}

beforeAll(async () => {
  const t = await privateTenant(admin, 'linkmisdetect')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
  const [space] = await db.sql<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Misdetect') RETURNING id`
  SPACE = space!.id
  await writeTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  ])
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  ]).catch(() => {})
  await db?.release()
  await dispose?.()
  await admin.end()
  await pool.end()
})

describe('unresolvable page links are reported', () => {
  // Docmost links pages by percent-encoded relative path. The Docmost dialect rewrites those links.
  it('resolves a Docmost-shaped page link', async () => {
    await fresh()
    const report = await run({
      'docmost-metadata.json': strToU8('{"source":"docmost","version":"0.1"}'),
      'Handbook.md': strToU8('# Handbook\n\nStart with [Onboarding](Handbook/Onboarding.md).\n'),
      'Handbook/Onboarding.md': strToU8('# Onboarding\n\nBack to [Handbook](../Handbook.md).\n'),
    })
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept'), 'nothing left to report').toEqual([])
    expect(await bodyOf('Handbook')).toMatch(/\(\/p\/[0-9a-f-]{36}\)/)
    expect(await bodyOf('Onboarding')).toMatch(/\(\/p\/[0-9a-f-]{36}\)/)
    // Both targets were in the archive, so neither counts as dead.
    expect(report.deadCrossLinks).toBe(0)
  }, 300_000)

  it('resolves the same shape without a manifest, claimed by the Outline dialect', async () => {
    // The same link shape without a manifest, e.g. a re-zipped export.
    await fresh()
    const report = await run({
      'Handbook.md': strToU8('# Handbook\n\nStart with [Onboarding](Handbook/Onboarding.md).\n'),
      'Handbook/Onboarding.md': strToU8('# Onboarding\n\nBack to [Handbook](../Handbook.md).\n'),
    })
    // The Outline dialect claims the archive by its relative `.md` links and resolves them.
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept'), 'nothing left to report').toEqual([])
    expect(await bodyOf('Handbook')).toMatch(/\(\/p\/[0-9a-f-]{36}\)/)
    expect(await bodyOf('Onboarding')).toMatch(/\(\/p\/[0-9a-f-]{36}\)/)
    expect(report.deadCrossLinks).toBe(0)
  }, 300_000)

  it('reports a page link that no dialect can resolve', async () => {
    // A bare directory path matches neither Docmost (needs its manifest) nor Outline (needs a `.md` or
    // `/doc/` URL), so it is read as a vault and reported.
    await fresh()
    const report = await run({
      'Handbook.md': strToU8('# Handbook\n\nStart with [Onboarding](Handbook/Onboarding).\n'),
      'Handbook/Onboarding.md': strToU8('# Onboarding\n\nThe first day.\n'),
    })
    const kept = report.degraded.filter((d) => d.code === 'sourcePageLinkKept')
    expect(kept.map((d) => `${d.node}: ${d.params?.target}`)).toEqual(['Handbook: Handbook/Onboarding'])
    expect(await bodyOf('Handbook')).toContain('(Handbook/Onboarding)')
    expect(report.deadCrossLinks).toBe(0)
  }, 300_000)

  it('resolves an Outline document URL to the imported page', async () => {
    await fresh()
    const report = await run({
      'Engineering/Runbook.md': strToU8('# Runbook\n\nSee [Deploys](/doc/deploys-a1b2c3d4e5).\n'),
      'Engineering/Deploys.md': strToU8('# Deploys\n\nNothing here yet.\n'),
    })
    // The Outline dialect matches the slug in the URL to a document in the archive.
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept')).toEqual([])
    expect(await bodyOf('Runbook')).toMatch(/\(\/p\/[0-9a-f-]{36}\)/)
  }, 300_000)

  it('reports a /doc/ link whose document is not in the archive', async () => {
    // An Outline URL pointing outside the export cannot be resolved.
    await fresh()
    const report = await run({
      'Engineering/Runbook.md': strToU8('# Runbook\n\nSee [Deploys](/doc/elsewhere-z9y8x7w6v5).\n'),
    })
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept').map((d) => d.params?.target))
      .toEqual(['/doc/elsewhere-z9y8x7w6v5'])
    expect(await bodyOf('Runbook')).toContain('/doc/elsewhere-z9y8x7w6v5')
  }, 300_000)

  it('handles percent-encoded paths like plain ones', async () => {
    // Docmost percent-encodes zip paths and links, so non-ASCII titles must be decoded before matching.
    await fresh()
    const report = await run({
      'Index.md': strToU8('# Index\n\n[手順書](%E6%89%8B%E9%A0%86%E6%9B%B8.md)\n'),
      '手順書.md': strToU8('# 手順書\n\nBody.\n'),
    })
    // Without a manifest the Outline dialect claims the archive by its links and resolves them.
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept')).toEqual([])
    expect(await bodyOf('Index')).toMatch(/\(\/p\/[0-9a-f-]{36}\)/)
  }, 300_000)

  it('reports an encoded path that no dialect resolves', async () => {
    // A bare encoded directory path: the report must decode it before comparing.
    await fresh()
    const report = await run({
      'Index.md': strToU8('# Index\n\n[手順書](%E6%89%8B%E9%A0%86%E6%9B%B8)\n'),
      '手順書.md': strToU8('# 手順書\n\nBody.\n'),
    })
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept').map((d) => d.params?.target))
      .toEqual(['%E6%89%8B%E9%A0%86%E6%9B%B8'])
  }, 300_000)

  it('does not report a link whose target is not in the archive', async () => {
    // That case counts as `deadCrossLinks`. Reporting it here too would double-count.
    await fresh()
    const report = await run({
      'Only.md': strToU8('# Only\n\n[Gone](Somewhere/Else.md) and [out](https://example.com/x.md)\n'),
    })
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept')).toEqual([])
  }, 300_000)

  it('does not report a link the vault dialect resolved', async () => {
    // The report describes the finished body, so resolved wikilinks never appear.
    await fresh()
    const report = await run({
      'Home.md': strToU8('# Home\n\nSee [[Runbook]].\n'),
      'Runbook.md': strToU8('# Runbook\n\nStop the writer first.\n'),
    })
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept')).toEqual([])
    expect(await bodyOf('Home')).toContain('/p/')
  }, 300_000)
})
