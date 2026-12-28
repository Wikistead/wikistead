// Imports a zipped Obsidian vault through importArchive, including attachments, canvas, Dataview and
// comments. Anything that cannot be represented must appear in the report by name.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { importArchive } from '../import/index.js'
import { rewriteWikilinks, detectVaultDegradations, canvasDegradations, noteNameOf } from '../import/obsidian.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)

const VAULT: Record<string, Uint8Array> = {
  'Home.md': strToU8([
    '---',
    'tags: [index, vault]',
    '---',
    '',
    '# Home',
    '',
    'Start at [[Meeting notes]] or the [[Projects/Roadmap|roadmap]].',
    'A section link: [[Meeting notes#Decisions]].',
    'An embedded picture: ![[diagram.png]]',
    'An embedded NOTE: ![[Meeting notes]]',
    'A link to something that left the vault: [[Deleted note]].',
    '',
    '```dataview',
    'LIST FROM #index',
    '```',
    '',
    '%%a private aside%%',
    '',
  ].join('\n')),
  'Meeting notes.md': strToU8('# Meeting notes\n\n## Decisions\n\nWe chose Postgres.\n'),
  'Projects/Roadmap.md': strToU8('# Roadmap\n\nBack to [[Home]].\n'),
  'attachments/diagram.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
  'Board.canvas': strToU8('{"nodes":[],"edges":[]}'),
}

let db: TenantDb
let dispose: () => Promise<void>
let TENANT: string
let SPACE: string
const USER = 'dev-user'

beforeAll(async () => {
  const t = await privateTenant(admin, 'obsimp')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
  const [space] = await db.sql<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name)
    VALUES (gen_random_uuid()::text, ${TENANT}, 'Vault target') RETURNING id`
  SPACE = space!.id
  // The tenant slug is fixed, so clear pages left by an interrupted run.
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT}`
  await writeTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
  ])
}, 120_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
  ]).catch(() => {})
  await db?.release()
  await dispose?.()
  await admin.end()
  await pool.end()
})

async function importVault() {
  return importArchive(
    { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
    zipSync(VAULT),
    { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
  )
}

describe('an Obsidian vault imports end to end', () => {
  it('creates a page per note, resolves wikilinks, and reports what it could not represent', async () => {
    const report = await importVault()

    expect(report.pagesCreated, 'one page per note, and one for the folder').toBe(4)

    const rows = await db.sql<{ title: string; ydoc: Buffer }[]>`
      SELECT title, ydoc FROM pages WHERE tenant_id = ${TENANT} ORDER BY title`
    const bodyOf = async (title: string) => {
      const Y = await import('yjs')
      const row = rows.find((r) => r.title === title)
      expect(row, `page "${title}" exists`).toBeTruthy()
      const doc = new Y.Doc()
      Y.applyUpdate(doc, new Uint8Array(row!.ydoc))
      return doc.getText('content').toString()
    }
    const home = await bodyOf('Home')
    const idOf = async (title: string) => {
      const [r] = await db.sql<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${TENANT} AND title = ${title}`
      return r!.id
    }

    expect(home, 'plain wikilink resolved').toContain(`[Meeting notes](/p/${await idOf('Meeting notes')})`)
    expect(home, 'labelled wikilink keeps its label').toContain(`[roadmap](/p/${await idOf('Roadmap')})`)

    // The heading anchor is dropped and reported.
    expect(home, 'the anchor is not carried into a link we cannot guarantee').not.toContain('#Decisions')
    expect(report.degraded.map((d) => d.what), 'the dropped anchor is reported')
      .toContain('wikilink heading anchor dropped')

    // The image embed became an attachment, while the note embed became a link and a degradation.
    expect(home, 'file embed became the attachment').toMatch(/!\[diagram\.png\]\(wks-attachment:[^)]+\)/)
    expect(report.degraded.map((d) => d.what), 'note embed degraded to a link, and said so')
      .toContain('note embed became a link')

    // A link out of the vault is left alone and counted.
    expect(home, 'the unresolvable link keeps its text').toContain('[[Deleted note]]')
    expect(report.deadCrossLinks, 'and it is counted').toBeGreaterThan(0)

    // Obsidian tags map directly to page tags.
    expect(home, 'tags survive as the product reads them').toContain('tags: [index, vault]')

    const what = report.degraded.map((d) => d.what)
    expect(what, 'dataview').toContain('Dataview query kept as source')
    expect(what, 'obsidian comment').toContain('left as a draft because it has %% comments')
    expect(what, 'canvas').toContain('Canvas file not imported')

    // Import does not publish anything.
    expect(report.published).toBe(0)
  }, 180_000)
})

// The pure transforms.
describe('the dialect rules, as functions', () => {
  const resolve = {
    hrefByName: new Map([['note', '/p/n1'], ['other', '/p/n2']]),
    embedByName: new Map([['pic.png', '![pic.png](wks-attachment:a1)']]),
  }
  const node = { title: 'T' }

  it('inlines a file embed, and turns a note embed into a reported link', () => {
    const file = rewriteWikilinks('![[pic.png]]', node, resolve)
    expect(file.markdown).toBe('![pic.png](wks-attachment:a1)')
    expect(file.degraded).toEqual([])

    const note = rewriteWikilinks('![[Note]]', node, resolve)
    expect(note.markdown).toBe('[Note](/p/n1)')
    expect(note.degraded[0]?.what).toBe('note embed became a link')
  })

  it('matching is case-insensitive, the way the vault itself resolves', () => {
    expect(rewriteWikilinks('[[NOTE]]', node, resolve).markdown).toBe('[NOTE](/p/n1)')
  })

  it('an unresolvable embed is left verbatim and counted, not turned into a broken image', () => {
    const r = rewriteWikilinks('![[missing.png]]', node, resolve)
    expect(r.markdown).toBe('![[missing.png]]')
    expect(r.deadLinks).toBe(1)
  })

  it('a note name is the basename, so folder depth does not affect [[…]]', () => {
    expect(noteNameOf('Projects/Roadmap')).toBe('Roadmap')
    expect(noteNameOf('Roadmap')).toBe('Roadmap')
  })

  it('detectVaultDegradations reports dataview, and ignores ordinary prose', () => {
    expect(detectVaultDegradations({ title: 'T', markdown: 'just text\n' })).toEqual([])
    const noisy = detectVaultDegradations({ title: 'T', markdown: '```dataview\nLIST\n```\n%%x%%\n' })
    expect(noisy.map((d) => d.what)).toEqual(['Dataview query kept as source'])
  })

  it('canvasDegradations names each .canvas file and ignores everything else', () => {
    expect(canvasDegradations(['a.canvas', 'b.md', 'c.CANVAS']).map((d) => d.node)).toEqual(['a.canvas', 'c.CANVAS'])
  })
})

// Losses that could go unreported or be reported under the wrong name.
describe('a vault callout becomes this product\'s callout', () => {
  it('converts the type and the title, and reports what has no equivalent', async () => {
    const { convertVaultCallouts } = await import('../import/obsidian.js')
    const warn = convertVaultCallouts('> [!warning] Careful\n> mind the gap\n', { title: 'N' })
    expect(warn.markdown, 'the product\'s own notation').toContain(':::warning[Careful]')
    expect(warn.markdown, 'the body survives').toContain('mind the gap')
    expect(warn.markdown, 'and no foreign notation is left on screen').not.toContain('[!warning]')
    expect(warn.degraded, 'a type with an equivalent is not a degrade').toEqual([])

    // An unknown type maps to `note` and is reported.
    const bug = convertVaultCallouts('> [!bug] Known issue\n> it crashes\n', { title: 'N' })
    expect(bug.markdown).toContain(':::danger[Known issue]')

    const quote = convertVaultCallouts('> [!question] Why\n> because\n', { title: 'N' })
    expect(quote.markdown).toContain(':::note[Why]')
    expect(quote.degraded.map((d) => d.what).join(' '), 'the lost distinction is named').toMatch(/question/)

    const colons = '> [!note] Syntax\n> Write this:\n> :::\n> and more\n'
    expect(convertVaultCallouts(colons, { title: 'N' }), 'a line of ::: would close the callout early')
      .toMatchObject({ markdown: colons, degraded: [{ code: 'calloutBecameQuote' }] })

    const folded = convertVaultCallouts('> [!note]- Hidden\n> body\n', { title: 'N' })
    expect(folded.degraded.map((d) => d.what).join(' ')).toMatch(/collaps/i)

    const plain = convertVaultCallouts('> just a quote\n', { title: 'N' })
    expect(plain.markdown).toBe('> just a quote\n')
    expect(plain.degraded).toEqual([])
  })
})

describe('the report names what was lost', () => {
  it('calls a block reference a block reference, and keeps the fragment in the detail', async () => {
    const { rewriteWikilinks } = await import('../import/obsidian.js')
    const hrefByName = new Map([['runbook', '/p/abc']])
    const embedByName = new Map<string, string>()

    const blockRef = rewriteWikilinks('see [[Runbook#^decision1]]', { title: 'N' }, { hrefByName, embedByName })
    expect(blockRef.degraded[0]?.what, 'not "heading anchor"').toMatch(/block reference/)
    expect(blockRef.degraded[0]?.detail, 'the detail names which one').toContain('#^decision1')

    const heading = rewriteWikilinks('see [[Runbook#Rollback]]', { title: 'N' }, { hrefByName, embedByName })
    expect(heading.degraded[0]?.what).toMatch(/heading anchor/)

    const embed = rewriteWikilinks('![[Runbook#Rollback]]', { title: 'N' }, { hrefByName, embedByName })
    expect(embed.degraded[0]?.detail, 'the dropped section appears in the detail').toContain('#Rollback')
  })

  it('reports a dropped image size, an inline Dataview expression and a stray block id', async () => {
    const { rewriteWikilinks, detectVaultDegradations } = await import('../import/obsidian.js')
    const sized = rewriteWikilinks('![[pic.png|300]]', { title: 'N' }, {
      hrefByName: new Map(), embedByName: new Map([['pic.png', '![pic.png](wks-attachment:1)']]),
    })
    expect(sized.markdown, 'the picture still arrives').toContain('wks-attachment:1')
    expect(sized.degraded.map((d) => d.what).join(' '), 'the sizing is reported').toMatch(/size|caption/)

    const shapes = detectVaultDegradations({ title: 'N', markdown: 'total `=this.file.size` bytes\n\nA paragraph. ^blk9\n' })
    const said = shapes.map((d) => d.what).join(' | ')
    expect(said, 'the inline Dataview form is reported like the fenced one').toMatch(/inline Dataview/)
    expect(said, 'and the block id residue is named').toMatch(/block identifier/)
  })
})

describe('drawings and raw HTML are converted or reported', () => {
  it('turns an Excalidraw note into a drawing, and reports the one it cannot read', async () => {
    const { convertExcalidrawNote, isExcalidrawNote } = await import('../import/obsidian.js')
    expect(isExcalidrawNote('Sketch.excalidraw.md')).toBe(true)
    expect(isExcalidrawNote('Notes.md')).toBe(false)

    const scene = '{"elements":[],"appState":{}}'
    const parsed = convertExcalidrawNote(
      `# Excalidraw Data\n\n## Drawing\n\`\`\`json\n${scene}\n\`\`\`\n`, { title: 'Sketch' })
    expect(parsed.markdown, 'the product renders it as a drawing').toContain('```excalidraw')
    expect(parsed.markdown, 'and the scene is the note\'s own').toContain('"elements"')
    expect(parsed.degraded, 'a drawing that arrives is not a degrade').toEqual([])

    // The plugin's compressed variant cannot be read, so it is reported.
    const compressed = convertExcalidrawNote('## Drawing\n```compressed-json\nN4Ig…\n```\n', { title: 'Sketch' })
    expect(compressed.degraded.map((d) => d.what).join(' ')).toMatch(/compressed/)
    expect(compressed.markdown, 'the source is kept rather than thrown away').toContain('compressed-json')
  })

  it('reports raw HTML blocks a Notion export leaves in the Markdown', async () => {
    const { detectVaultDegradations } = await import('../import/obsidian.js')
    const said = detectVaultDegradations({
      title: 'N', markdown: '<aside>note to self</aside>\n\n<details><summary>more</summary>body</details>\n',
    }).map((d) => `${d.what} ${d.detail ?? ''}`).join(' | ')
    expect(said, 'raw HTML is reported').toMatch(/raw HTML/)
    expect(said).toMatch(/aside/)
  })
})
