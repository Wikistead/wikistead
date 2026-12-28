// The sample exports under fixtures/, imported for real: where each page lands, what it says, and
// whether anyone else can read it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { importArchive, type ImportReport } from '../import/index.js'
import { MAX_PAGE_DEPTH } from '../routes/pages.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { privateTenant } from './helpers/private-tenant.js'
import { zipFixture } from './helpers/import-fixture.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
let db: TenantDb
let dispose: () => Promise<void>
let TENANT: string

interface Imported { id: string; title: string; parent: string | null; published: boolean; body: string }

async function importZip(zip: Uint8Array): Promise<{ report: ImportReport; page: (title: string, parent?: string | null) => Imported; pages: Imported[] }> {
  const [space] = await db.sql<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Sample') RETURNING id`
  await writeTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${space!.id}` },
    { user: `user:${USER}`, relation: 'manager', object: `space:${space!.id}` },
  ])
  const report = await importArchive(
    { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
    zip, { tenantId: TENANT, spaceId: space!.id, userId: USER, plan: 'free', publish: true },
  )
  const rows = await db.sql<{ id: string; title: string; parent: string | null; published: boolean; ydoc: Buffer | null }[]>`
    SELECT p.id, p.title, q.title AS parent, (p.published_at IS NOT NULL) AS published, p.ydoc
    FROM pages p LEFT JOIN pages q ON q.id = p.parent_id WHERE p.space_id = ${space!.id}`
  const pages = rows.map((r) => {
    const doc = new Y.Doc()
    if (r.ydoc) Y.applyUpdate(doc, new Uint8Array(r.ydoc))
    return { ...r, body: doc.getText('content').toString() }
  })
  const page = (title: string, parent?: string | null): Imported => {
    const hit = pages.filter((p) => p.title === title && (parent === undefined || p.parent === parent))
    expect(hit, `one page "${title}" under ${parent ?? 'anything'}`).toHaveLength(1)
    return hit[0]!
  }
  return { report, page, pages }
}

beforeAll(async () => {
  const t = await privateTenant(admin, 'impfix')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
}, 120_000)

afterAll(async () => {
  await db?.release()
  await dispose?.()
  await admin.end()
  await pool.end()
})

describe('the sample vault', () => {
  let vault: Awaited<ReturnType<typeof importZip>>
  beforeAll(async () => { vault = await importZip(zipFixture('obsidian-vault')) }, 120_000)

  it('keeps its folders, and publishes a folder page whose notes are published', () => {
    expect(vault.page('Garden plan').parent).toBe('Garden')
    expect(vault.page('Garden').parent).toBe('Projects')
    expect(vault.page('Projects').published).toBe(true)
    expect(vault.page('Recipes').published).toBe(true)
  })

  it('resolves links written as a full path, a partial path or a name, and leaves code alone', () => {
    const home = vault.page('Home', null).body
    const link = (p: Imported) => `/p/${p.id}`
    const bread = vault.page('Bread recipe')
    const plan = vault.page('Garden plan')
    expect(home).toContain(`[Bread recipe](${link(bread)}), [the loaf](${link(bread)})`)
    expect(home).toContain(`[Projects/Garden/Garden plan](${link(plan)}).`)
    expect(home).toContain(`[the beds](${link(plan)})`)
    expect(home).toContain(`[Projects/Garden/Home](${link(vault.page('Home', 'Garden'))})`)
    expect(home).toContain(`| [plan](${link(plan)}) | garden |`)
    expect(home).toContain('[[Not written yet]]')
    expect(home).toContain('`[[Bread recipe]]`')
    expect(home).toContain('[[Projects/Garden/Garden plan]] %% not a comment %%')
    expect(home).toMatch(/!\[kitchen\.png\]\(wks-attachment:/)
    expect(plan.body).toContain(`[Home](${link(vault.page('Home', null))})`)
    expect(plan.body).toMatch(/\[The manual\]\(wks-attachment:/)
  })
})

describe('what a real vault writes', () => {
  it('keeps a link in a callout title, a link within the note and an image with a display hint', async () => {
    const { page, report } = await importZip(zipFixture('obsidian-vault'))
    const bread = page('Bread recipe')
    expect(bread.body).toContain(`:::tip\nRead [the home page](/p/${page('Home', null).id}) first\n:::`)
    expect(bread.body).toContain(`Back to [Steps](/p/${bread.id}) or [the start](/p/${bread.id}).`)
    expect(bread.body).toMatch(/!\[\]\(wks-attachment:[0-9a-f-]{36}\)/)
    expect(report.degraded.filter((d) => d.node === 'Bread recipe').map((d) => d.code))
      .toEqual(expect.arrayContaining(['calloutTitleMoved', 'headingAnchorDropped', 'blockRefDropped', 'embedSizeDropped']))
  }, 120_000)
})

describe('a heading that repeats the title', () => {
  it('is removed from vault and Notion pages, and a different heading stays', async () => {
    const vault = await importZip(zipFixture('obsidian-vault'))
    expect(vault.page('Bread recipe').body.startsWith('Flour and water.')).toBe(true)
    expect(vault.page('Home', null).body.startsWith('---\ntags: [home, index]\naliases: [Start]\n---\nWelcome.')).toBe(true)
    expect(vault.page('Garden plan').body.startsWith('# Plan for spring')).toBe(true)
    expect(vault.report.degraded.filter((d) => d.code === 'titleHeadingRemoved').map((d) => d.node).sort())
      .toEqual(['Bread recipe', 'Home', 'Notes 日本語'])

    const notion = await importZip(zipFixture('notion-export'))
    expect(notion.page('Meeting notes').body.startsWith('Created: March 1, 2024')).toBe(true)
  }, 120_000)

  it('still publishes a page that held nothing else', async () => {
    const { page } = await importZip(zipSync({ 'Only a title.md': strToU8('# Only a title\n') }))
    expect(page('Only a title')).toMatchObject({ body: '', published: true })
  })
})

describe('Notion callouts', () => {
  it('become callouts, nested ones included, and code keeps its tags', async () => {
    const { page, report } = await importZip(zipFixture('notion-export'))
    const wiki = page('Team Wiki').body
    expect(wiki).toContain([
      '::::note',
      '💡 A callout from Notion',
      '',
      '- with a list',
      '- of two items',
      '',
      ':::note',
      '[alert](https://www.notion.so/icons/alert_gray.svg)',
      '',
      'A callout inside a callout.',
      ':::',
      '::::',
    ].join('\n'))
    expect(wiki).toContain('```html\n<aside>kept: this is code</aside>\n```')
    expect(report.degraded.filter((d) => d.code === 'asideBecameCallout').map((d) => d.detail)).toEqual(['2 callout(s)'])
    expect(report.degraded.filter((d) => d.code === 'calloutIconKeptAsLink')).toHaveLength(1)
  }, 120_000)
})

describe('a Notion database inside a page', () => {
  it('sits under that page with its rows under it, and the link goes to it', async () => {
    const { page } = await importZip(zipFixture('notion-export'))
    const tasks = page('Tasks')
    expect(tasks.parent).toBe('Team Wiki')
    expect(page('Paint wall').parent).toBe('Tasks')
    expect(tasks.body).toContain('| Buy paint | Done |')
    expect(page('Team Wiki').body).toContain(`[Tasks](/p/${tasks.id})`)
    expect(page('Team Wiki').body).not.toContain('wks-attachment:')
  }, 120_000)
})

describe('a note with %% comments', () => {
  it('arrives as a draft with its text, is named in the report, and nothing else is held back', async () => {
    const { page, report } = await importZip(zipFixture('obsidian-vault'))
    for (const title of ['Running log', 'Notes 日本語']) expect(page(title), title).toMatchObject({ published: false })
    expect(page('Running log').body).toBe('Ran 5 km. %%knee hurt, do not tell the team%%\n')
    // Home and Bread recipe only show the signs, in code and escaped.
    for (const title of ['Bread recipe', 'Garden plan']) expect(page(title), title).toMatchObject({ published: true })
    expect(page('Home', null)).toMatchObject({ published: true })
    expect(report.degraded.filter((d) => d.code === 'obsidianCommentKept').map((d) => d.node).sort())
      .toEqual(['Notes 日本語', 'Running log'])
    // A folder holding only drafts says nothing to anyone else either.
    expect(page('Health').published).toBe(false)
  }, 120_000)

  it('holds a note whose comment was never closed', async () => {
    const { page } = await importZip(zipSync({
      'open.md': strToU8('Shown.\n\n%%\nhidden to the end\n'),
      'plain.md': strToU8('A 100%% sure thing.\n'),
    }))
    expect(page('open').published).toBe(false)
    expect(page('plain').published).toBe(true)
  }, 120_000)
})

describe('folders deeper than the page tree goes', () => {
  it('imports every note, putting the deepest beside each other, and says which moved', async () => {
    const dirs = Array.from({ length: MAX_PAGE_DEPTH + 3 }, (_, i) => `level${i}`).join('/')
    const { report, pages } = await importZip(zipSync({ [`${dirs}/bottom.md`]: strToU8('deep'), 'top.md': strToU8('x') }))
    expect(report.pagesCreated).toBe(MAX_PAGE_DEPTH + 3 + 2)
    expect(pages.find((p) => p.title === 'bottom')!.body).toBe('deep')
    expect(report.degraded.filter((d) => d.code === 'nestingFlattened').length).toBeGreaterThan(0)
  }, 120_000)
})
