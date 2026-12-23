// Tested on archives exported by Docmost 0.95.0 (fixtures/docmost-0.95.0/PROVENANCE.md).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { importArchive, prepareImport, type ImportReport } from '../import/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const FIXTURES = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/docmost-0.95.0')

let db: TenantDb
let dispose: () => Promise<void>
let TENANT: string
let SPACE: string

const deps = () => ({ db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() })
const archive = (name: string): Uint8Array => new Uint8Array(readFileSync(join(FIXTURES, name)))
const run = (name: string): Promise<ImportReport> =>
  importArchive(deps(), archive(name), { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' })

async function fresh(): Promise<void> {
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT}`
}

async function pages(): Promise<{ id: string; title: string; body: string }[]> {
  const Y = await import('yjs')
  const rows = await db.sql<{ id: string; title: string; ydoc: Buffer }[]>`
    SELECT id, title, ydoc FROM pages WHERE tenant_id = ${TENANT} ORDER BY title`
  return rows.map((r) => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, new Uint8Array(r.ydoc))
    return { id: r.id, title: r.title, body: doc.getText('content').toString() }
  })
}

beforeAll(async () => {
  const t = await privateTenant(admin, 'docmost-dialect')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
  const [space] = await db.sql<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Docmost') RETURNING id`
  SPACE = space!.id
  await writeTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  ])
}, 180_000)

afterAll(async () => {
  await fresh().catch(() => {})
  await db?.release?.()
  await dispose?.()
  await admin.end()
})

describe('importing a Docmost export', () => {
  it('has three archives exported by Docmost', () => {
    // Guard against the fixtures going missing.
    const zips = readdirSync(FIXTURES).filter((f) => f.endsWith('.zip'))
    console.log(`[docmost] ${zips.length} Docmost archive(s) under ${FIXTURES}`)
    expect(zips.sort()).toEqual([
      'page-subtree.zip', 'space-two-attachments-same-name.zip', 'space-with-attachment.zip', 'space.zip',
    ])
    for (const z of zips) expect(archive(z).byteLength, `${z} carries bytes`).toBeGreaterThan(200)
  })

  it('is detected as docmost rather than filed as a vault', () => {
    // Without the dialect these would be read as an Obsidian vault.
    for (const z of ['page-subtree.zip', 'space.zip', 'space-with-attachment.zip', 'space-two-attachments-same-name.zip']) {
      expect(prepareImport(archive(z)).sourceKind, z).toBe('docmost')
    }
  })

  it('takes the title from the heading, not the file name', async () => {
    await fresh()
    await run('space.zip')
    const titles = (await pages()).map((p) => p.title)
    // The exporter deletes the slash from the entry name, so the title must come from the heading.
    expect(titles).toContain('運用手順 / 日次')
    expect(titles.some((t) => t.includes('運用手順  日次')), 'the file name is not the title').toBe(false)
    // The heading is removed from the body so the title is not printed twice.
    const jp = (await pages()).find((p) => p.title === '運用手順 / 日次')!
    expect(jp.body.startsWith('#'), 'the title heading was taken out of the body').toBe(false)
  })

  it('rewrites every internal link despite differing encodings', async () => {
    await fresh()
    const report = await run('space.zip')
    const all = await pages()
    const handbook = all.find((p) => p.title === 'Handbook')!
    const idOf = (title: string, nth = 0) => all.filter((p) => p.title === title)[nth]!.id
    // ASCII, non-ASCII (encoded in the link, raw in the entry name), and a duplicate title with
    // parentheses.
    expect(handbook.body).toContain(`(/p/${idOf('Onboarding')})`)
    expect(handbook.body).toContain(`(/p/${idOf('運用手順 / 日次')})`)
    expect(handbook.body).toContain(`(/p/${idOf('Outside The Export')})`)
    expect(handbook.body).toMatch(/\[Runbook\]\(\/p\/[0-9a-f-]{36}\)/)
    expect(handbook.body).toMatch(/\[Runbook dup\]\(\/p\/[0-9a-f-]{36}\)/)
    // No archive paths remain, and the external link is unchanged.
    expect(handbook.body).not.toContain('.md)')
    expect(handbook.body).toContain('(https://example.com/docs)')
    expect(report.deadCrossLinks, 'no link was counted dead').toBe(0)
    // No `sourcePageLinkKept` report, since every link resolved.
    expect(report.degraded.filter((d) => d.code === 'sourcePageLinkKept')).toEqual([])
  })

  it('resolves a link written as the product’s own URL when that page came too', async () => {
    await fresh()
    const report = await run('page-subtree.zip')
    const all = await pages()
    // Docmost rewrites a link to a page outside the export as an absolute URL, which is left alone.
    const handbook = all.find((p) => p.title === 'Handbook')!
    expect(handbook.body).toMatch(/\(http:\/\/localhost:3399\/s\/general\/p\/[0-9A-Za-z]+\)/)
    expect(report.deadCrossLinks, 'a page outside the export is not a dead link').toBe(0)
    // The four exported pages are addressed.
    expect(handbook.body.match(/\(\/p\/[0-9a-f-]{36}\)/g)?.length).toBe(4)
  })

  it('finds an attachment whose entry name has an empty path segment', async () => {
    await fresh()
    const report = await run('space-with-attachment.zip')
    // The entry name is `Handbook//files/<id>/<name>`.
    expect(report.attachmentsImported, 'the image came in').toBe(1)
    expect(report.attachmentsSkipped).toEqual([])
    const onboarding = (await pages()).find((p) => p.title === 'Onboarding')!
    expect(onboarding.body).toMatch(/!\[[^\]]*\]\(wks-attachment:[0-9a-f-]{36}\)/)
    expect(onboarding.body).not.toContain('files/')
  })

  it('keeps same-named attachments separate per page', async () => {
    // Two pages may attach different files with one name, so resolution must match the full path rather
    // than fall back to the file name.
    await fresh()
    const report = await run('space-two-attachments-same-name.zip')
    expect(report.attachmentsImported, 'both files came in').toBe(2)
    const all = await pages()
    const idIn = (title: string) =>
      /wks-attachment:([0-9a-f-]{36})/.exec(all.find((p) => p.title === title)!.body)?.[1] ?? null
    const onboarding = idIn('Onboarding')
    const runbook = idIn('Runbook')
    expect(onboarding, 'Onboarding shows an attachment').toBeTruthy()
    expect(runbook, 'Runbook shows an attachment').toBeTruthy()
    expect(runbook, 'the two pages do not share one file').not.toBe(onboarding)
  })
})
