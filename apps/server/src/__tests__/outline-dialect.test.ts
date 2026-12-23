// Imports an archive produced by Outline 1.9.2 (see fixtures/outline-1.9.2/PROVENANCE.md). Its links are
// percent-encoded once more than the file names they point at.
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
import { outlineKey, outlineLinkKey, resolveOutlineRelative, splitBrokenAbsolute, looksLikeOutlineExport } from '../import/outline.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const FIXTURES = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/outline-1.9.2')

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
  const t = await privateTenant(admin, 'outlineimp')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
  const [space] = await db.sql<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Outline') RETURNING id`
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

describe('an Outline export is read as one', () => {
  it('the fixture is present and not empty', () => {
    const zips = readdirSync(FIXTURES).filter((f) => f.endsWith('.zip'))
    console.log(`[outline-dialect] ${zips.length} Outline archive(s) under ${FIXTURES}`)
    expect(zips.sort()).toEqual(['collection-export.zip'])
    expect(archive('collection-export.zip').byteLength).toBeGreaterThan(200)
  })

  it('is detected as outline, not as a vault', () => {
    // Outline uses the same directory layout as a vault. Only the links tell them apart.
    expect(prepareImport(archive('collection-export.zip')).sourceKind).toBe('outline')
  })

  it('resolves the internal links, including the one whose title has a slash in it', async () => {
    await fresh()
    const report = await run('collection-export.zip')
    const all = await pages()
    const parent = all.find((p) => p.title === 'Handbook' && p.body.includes('Onboarding'))
    expect(parent, `parent among ${all.map((p) => p.title).join(', ')}`).toBeTruthy()

    // Both internal links now point at page ids.
    const hrefs = [...parent!.body.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1] as string)
    const internal = hrefs.filter((h) => h.startsWith('/p/'))
    expect(internal.length, `resolved links among ${JSON.stringify(hrefs)}`).toBe(3)

    // This title's link is encoded one level more than the entry name (`%252F` vs `%2F`).
    expect(parent!.body).toContain('[運用](/p/')
    expect(report.deadCrossLinks, 'nothing in this archive is genuinely dead').toBe(0)
  })

  it('the external link is left alone, and the malformed absolute one is repaired', async () => {
    const all = await pages()
    const parent = all.find((p) => p.title === 'Handbook' && p.body.includes('Onboarding'))!
    // A real external link stays as written.
    expect(parent.body).toContain('[external](https://example.com/p/x)')
    // Outline can write an absolute internal link as `http://host./relative.md`. Treat it as internal.
    expect(parent.body, 'the host-glued form is not left in the body').not.toContain('localhost:3400.')
    expect(parent.body).toContain('[absolute](/p/')
  })

  it('keeps the exporter\'s duplicate-title suffix', async () => {
    const titles = (await pages()).map((p) => p.title).sort()
    // Two documents named `Runbook` export as `Runbook` and `Runbook (1)`. Removing the suffix would
    // merge them.
    expect(titles.filter((t) => t.startsWith('Runbook'))).toEqual(['Runbook', 'Runbook (1)'])
  })

  it('reports nothing as dropped', async () => {
    await fresh()
    const report = await run('collection-export.zip')
    // An Outline Markdown export has no manifest, front matter or metadata.
    expect(report.degraded.filter((d) => d.code.startsWith('outline'))).toEqual([])
  })
})

describe('the Outline path rules, in isolation', () => {
  it('decodes the link once and the entry name not at all', () => {
    // From the real archive:
    //   entry  Handbook/Handbook/<a Japanese title> %2F <rest>.md
    //   link   ./Handbook/%E9%81%8B…%20%252F%20…%E6%AC%A1.md
    const entry = 'Handbook/Handbook/運用手順 %2F 日次.md'
    const link = './Handbook/%E9%81%8B%E7%94%A8%E6%89%8B%E9%A0%86%20%252F%20%E6%97%A5%E6%AC%A1.md'
    expect(outlineLinkKey(link)).toBe('./handbook/運用手順 %2f 日次')
    expect(outlineKey(entry)).toBe('handbook/handbook/運用手順 %2f 日次')
    // Decoding the entry too would turn the escaped %2F into a real path separator.
    expect(outlineLinkKey(entry), 'decoding the entry side invents a separator').toContain('順 / 日次')
    expect(outlineKey(entry), 'leaving it as written keeps the escape').toContain('順 %2f 日次')
  })

  it('resolves a link against the directory its file sits in, not the file', () => {
    // Links are relative to the directory of the file.
    expect(resolveOutlineRelative('./Handbook/Onboarding.md', 'Handbook')).toBe('handbook/handbook/onboarding')
    expect(resolveOutlineRelative('../Handbook.md', 'Handbook/Handbook')).toBe('handbook/handbook')
  })

  it('does not claim a vault that also holds a relative .md link', () => {
    // A vault has the same layout, so a wikilink must rule Outline out.
    const vault = ['Notes/Daily.md', 'Notes/Index.md']
    const bodies: Record<string, string> = {
      'Notes/Index.md': 'See [[Daily]] and also [the same](./Daily.md).\n',
      'Notes/Daily.md': 'Today.\n',
    }
    expect(looksLikeOutlineExport(vault, (p) => bodies[p] ?? '')).toBe(false)
    // Without the wikilink, the relative link decides.
    const noWikilink: Record<string, string> = { ...bodies, 'Notes/Index.md': 'See [the same](./Daily.md).\n' }
    expect(looksLikeOutlineExport(vault, (p) => noWikilink[p] ?? '')).toBe(true)
  })

  it('tells an external link from a host-prefixed internal one', () => {
    expect(splitBrokenAbsolute('https://example.com/p/x'), 'a real external URL').toBeNull()
    expect(splitBrokenAbsolute('https://example.com/doc/a-b1c2d3e4f5'), 'an ordinary Outline URL').toBeNull()
    expect(splitBrokenAbsolute('http://localhost:3400./Handbook/Onboarding.md')).toBe('./Handbook/Onboarding.md')
  })
})
