// Uses markup Confluence actually writes.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { importArchive } from '../import/index.js'
import { confluenceHtmlToMarkdown, looksLikeConfluenceExport } from '../import/confluence.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)

const PAGE_HTML = `<!DOCTYPE html><html><head><title>Runbook</title></head><body>
<div id="main-content">
  <h1>Runbook</h1>
  <p>Restart the <strong>server</strong> with <code>pnpm dev</code>, then see <a href="Onboarding.html">Onboarding</a>.</p>
  <div class="confluence-information-macro confluence-information-macro-warning">
    <p>Do not run this in production.</p>
  </div>
  <div class="code panel" data-macro-name="code">
    <pre class="brush: bash">docker compose up -d
echo done</pre>
  </div>
  <ul><li>first</li><li>second<ul><li>nested</li></ul></li></ul>
  <table>
    <tr><th>Step</th><th colspan="2">Detail</th></tr>
    <tr><td>1</td><td>check</td><td>logs</td></tr>
  </table>
  <div data-macro-name="jira"><p>WIK-42</p></div>
  <p><img src="attachments/123/diagram.png" alt="diagram"></p>
</div>
</body></html>`

const EXPORT: Record<string, Uint8Array> = {
  'index.html': strToU8('<html><body><ul><li><a href="Runbook.html">Runbook</a></li></ul></body></html>'),
  'Runbook.html': strToU8(PAGE_HTML),
  'Onboarding.html': strToU8('<html><body><div id="main-content"><h1>Onboarding</h1><p>Welcome.</p></div></body></html>'),
  'attachments/123/diagram.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
}

let db: TenantDb
let dispose: () => Promise<void>
let TENANT: string
let SPACE: string
const USER = 'dev-user'

beforeAll(async () => {
  const t = await privateTenant(admin, 'confimport')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
  const [space] = await db.sql<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Confluence target') RETURNING id`
  SPACE = space!.id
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

describe('a Confluence HTML export imports as Markdown', () => {
  it('converts the page, names the macro it could not represent, and stores no HTML', async () => {
    const report = await importArchive(
      { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
      zipSync(EXPORT),
      { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
    )

    const rows = await db.sql<{ id: string; title: string; ydoc: Buffer }[]>`
      SELECT id, title, ydoc FROM pages WHERE tenant_id = ${TENANT}`
    const titles = rows.map((r) => r.title).sort()
    expect(titles, 'the export index is navigation, not a page').toEqual(['Onboarding', 'Runbook'])

    const Y = await import('yjs')
    const doc = new Y.Doc()
    Y.applyUpdate(doc, new Uint8Array(rows.find((r) => r.title === 'Runbook')!.ydoc))
    const body = doc.getText('content').toString()

    expect(body, 'no raw HTML reached the body').not.toMatch(/<div|<table|<script/i)

    expect(body, 'the heading repeating the title is gone').not.toContain('# Runbook')
    // A link to `Other.html` must point at the page that file became.
    const onboardingId = rows.find((r) => r.title === 'Onboarding')!.id
    expect(body, 'the internal page link resolved').toContain(`[Onboarding](/p/${onboardingId})`)
    expect(body, 'inline emphasis and code').toContain('Restart the **server** with `pnpm dev`')
    expect(body, 'the warning macro became the product\'s own directive').toContain(':::warning')
    expect(body, 'the code macro kept its language').toContain('```bash')
    expect(body, 'nested list').toMatch(/- second\n {2}- nested/)
    expect(body, 'table header').toContain('| Step | Detail |')
    expect(body, 'the unrepresentable macro leaves a marker').toContain('[Confluence macro: jira]')
    const what = report.degraded.map((d) => d.what)
    expect(what, 'and the report says so').toContain('Confluence macro has no equivalent')
    expect(what, 'the merged cell is reported too').toContain('merged table cells flattened')

    expect(report.published, 'import never publishes').toBe(0)
  }, 180_000)
})

describe('the Confluence conversion, as a function', () => {
  it('detects the export shape and ignores a folder of plain Markdown', () => {
    expect(looksLikeConfluenceExport(['index.html', 'Runbook.html'])).toBe(true)
    expect(looksLikeConfluenceExport(['Home.md', 'Projects/Roadmap.md'])).toBe(false)
  })

  it('reports the macro by name so the report can be acted on', () => {
    const { markdown, degraded } = confluenceHtmlToMarkdown('<div data-macro-name="jira"><p>WIK-1</p></div>', 'T')
    expect(markdown).toContain('[Confluence macro: jira]')
    expect(degraded[0]).toMatchObject({ what: 'Confluence macro has no equivalent', detail: 'jira' })
  })

  it('keeps the macro body rather than replacing it with the marker alone', () => {
    const { markdown } = confluenceHtmlToMarkdown('<div data-macro-name="expand"><p>hidden detail</p></div>', 'T')
    expect(markdown).toContain('hidden detail')
  })

  it('escapes a pipe inside a cell so one value cannot split the row', () => {
    const { markdown } = confluenceHtmlToMarkdown('<table><tr><th>A</th></tr><tr><td>x | y</td></tr></table>', 'T')
    expect(markdown.split('\n')[2]).toBe('| x \\| y |')
  })

  it('drops the contents of a script tag', () => {
    const { markdown } = confluenceHtmlToMarkdown('<div id="main-content"><script>alert(1)</script><p>ok</p></div>', 'T')
    expect(markdown).not.toContain('alert')
    expect(markdown).toContain('ok')
  })
})

// The tenant slug is fixed, so clear the space before each import or a previous run's pages answer.
async function freshSpace(): Promise<void> {
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT}`
}
async function bodyOfPage(title: string): Promise<string> {
  const Y = await import('yjs')
  const [row] = await db.sql<{ ydoc: Buffer }[]>`
    SELECT ydoc FROM pages WHERE tenant_id = ${TENANT} AND title = ${title}`
  expect(row, `page "${title}" was created`).toBeTruthy()
  const doc = new Y.Doc()
  Y.applyUpdate(doc, new Uint8Array(row!.ydoc))
  return doc.getText('content').toString()
}

// ── Links and references that must resolve after import ──────────────────────────────────────────
describe('a shared attachment belongs to the archive, not to the first page', () => {
  it('resolves an image referenced from a page that is not the first one', async () => {
    await freshSpace()
    const report = await importArchive(
      { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
      zipSync({
        'index.html': strToU8('<html><body><a href="AAA.html">AAA</a></body></html>'),
        'AAA.html': strToU8('<html><body><h1>AAA</h1><p>no picture here</p></body></html>'),
        'Img.html': strToU8('<html><body><h1>Img</h1><img src="attachments/pic.png" alt="pic"/></body></html>'),
        'attachments/pic.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]),
      }),
      { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
    )
    expect(report.attachmentsImported, 'the file is imported').toBe(1)
    const body = await bodyOfPage('Img')
    // The collector attaches shared files to the first root only. Other pages must still resolve them.
    expect(body, 'the referencing page points at the stored attachment').toMatch(/wks-attachment:/)
    expect(body, 'and not at the archive-relative path').not.toContain('attachments/pic.png')
  }, 300_000)
})

describe('a Confluence import never writes notation this product cannot parse', () => {
  it('turns a link to a page outside the export into text, and reports it', async () => {
    await freshSpace()
    const report = await importArchive(
      { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
      zipSync({
        'index.html': strToU8('<html><body>nav</body></html>'),
        'Here.html': strToU8('<html><body><h1>Here</h1><p>See <a href="Gone.html">gone</a>.</p></body></html>'),
      }),
      { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
    )
    const body = await bodyOfPage('Here')
    expect(body, 'no wikilink notation reaches the output').not.toMatch(/\[\[/)
    expect(body, 'the words survive as text').toContain('gone')
    expect(report.degraded.map((d) => d.what).join(' '), 'and the lost link is named')
      .toMatch(/outside the export/)
  }, 300_000)
})

describe('the Confluence macro people actually use converts', () => {
  it('renders an information macro as a callout, not as an unrepresentable quote', async () => {
    await freshSpace()
    const report = await importArchive(
      { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
      zipSync({
        'index.html': strToU8('<html><body>nav</body></html>'),
        'Info.html': strToU8('<html><body><h1>Info</h1><div class="confluence-information-macro confluence-information-macro-information"><p>Read this first.</p></div></body></html>'),
      }),
      { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
    )
    const body = await bodyOfPage('Info')
    expect(body, 'it becomes an info callout').toContain(':::info')
    expect(body).toContain('Read this first.')
    expect(report.degraded.map((d) => d.detail ?? '').join(' '), 'and is not reported as unrepresentable')
      .not.toContain('information')
  }, 300_000)
})

describe('an attachment link reaches the file it names', () => {
  // The attachment id only exists after materialisation, so the rewrite pass re-points the link.
  it('re-points a link to a file the archive carries', async () => {
    await freshSpace()
    const report = await importArchive(
      { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
      zipSync({
        'index.html': strToU8('<html><body>nav</body></html>'),
        'Doc.html': strToU8('<html><body><h1>Doc</h1><p><a href="attachments/paper.pdf">the paper</a></p></body></html>'),
        'attachments/paper.pdf': strToU8('%PDF-1.4 fake'),
      }),
      { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
    )
    const body = await bodyOfPage('Doc')
    expect(body, 'the link points at the imported attachment, in the notation this product reads')
      .toMatch(/\[the paper\]\(wks-attachment:[0-9a-f-]+\)/)
    expect(body, 'and no longer at a path the product does not serve').not.toContain('attachments/paper.pdf')
    expect(report.degraded.map((d) => d.what).join('\n'), 'nothing was lost, so nothing is reported lost')
      .not.toMatch(/attached file/)
  }, 300_000)

  it('reports a link to a file the archive does not carry', async () => {
    await freshSpace()
    const report = await importArchive(
      { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
      zipSync({
        'index.html': strToU8('<html><body>nav</body></html>'),
        'Doc.html': strToU8('<html><body><h1>Doc</h1><p><a href="attachments/missing.pdf">the paper</a></p></body></html>'),
      }),
      { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
    )
    expect(report.degraded.map((d) => `${d.what} ${d.detail ?? ''}`).join('\n'), 'the file that is not there is named')
      .toMatch(/attached file[\s\S]*missing\.pdf|missing\.pdf/)
  }, 300_000)
})

describe('Confluence shapes GFM can carry are carried', () => {
  it('keeps strikethrough and the state of a task list', async () => {
    const { markdown } = confluenceHtmlToMarkdown(
      '<html><body><h1>T</h1><p>this is <s>gone</s> now</p>' +
      '<ul class="inline-task-list"><li class="checked">shipped</li><li class="unchecked">pending</li></ul>' +
      '</body></html>', 'T')
    expect(markdown, 'strikethrough survives as GFM').toContain('~~gone~~')
    expect(markdown, 'a done task is a ticked box').toContain('- [x] shipped')
    expect(markdown, 'an open task is an empty box').toContain('- [ ] pending')
  })

  it('leaves an ordinary list alone', () => {
    const { markdown } = confluenceHtmlToMarkdown('<html><body><ul><li>one</li><li>two</li></ul></body></html>', 'T')
    expect(markdown).toContain('- one')
    expect(markdown).not.toContain('- [ ]')
  })
})

describe('a Confluence emoji does not become a broken image', () => {
  it('becomes the character, not a shortcode this product cannot render', () => {
    // Shortcodes are not rendered, so the fixed emoticon set maps to Unicode. The image itself lived
    // on the old instance and is not carried over.
    const { markdown, degraded } = confluenceHtmlToMarkdown(
      '<html><body><h1>T</h1><p>nice <img class="emoticon" src="/images/icons/emoticons/smile.png" alt="smile"/></p></body></html>',
      'T')
    expect(markdown, 'no link into the old installation').not.toContain('/images/icons/')
    expect(markdown, 'a standard character, which needs no renderer').toContain('🙂')
    expect(markdown, 'and not the shortcode').not.toContain(':smile:')
    expect(degraded, 'a mapped emoticon lost nothing, so it is not reported').toHaveLength(0)
  })

  it('leaves an ordinary image alone', () => {
    const { markdown } = confluenceHtmlToMarkdown(
      '<html><body><img src="attachments/pic.png" alt="pic"/></body></html>', 'T')
    expect(markdown).toContain('![pic](attachments/pic.png)')
  })
})

// ── The input this adapter does not read ────────────────────────────────────────────────────────
//
// Only the HTML export is supported. Storage-format elements such as `<ac:structured-macro>` would
// otherwise flatten to their inner text with an empty report, so they are reported. The archive is
// still imported (see confluence.ts) so one such page does not cost the user the rest.
describe('storage-format markup is declared, not swallowed', () => {
  it('names the macro it could not read, and keeps the text that was inside it', () => {
    const { markdown, degraded } = confluenceHtmlToMarkdown(
      '<div id="main-content"><p>Before</p><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">ENG-1</ac:parameter></ac:structured-macro><p>After</p></div>',
      'Ticket page')
    expect(degraded.map((d) => `${d.what} ${d.detail ?? ''}`).join(' | '), 'the macro is named')
      .toMatch(/storage-format markup not converted jira/)
    expect(degraded[0]?.node, 'and attributed to the page it was on').toBe('Ticket page')
    expect(markdown, 'the text inside it is not lost').toContain('ENG-1')
    expect(markdown, 'and it is labelled where it sits').toContain('[Confluence storage format: jira]')
    expect(markdown, 'the rest of the page is untouched').toContain('Before')
    expect(markdown).toContain('After')
  })

  it('names the attachment a storage-format image points at, since the file is in the archive', () => {
    const { degraded } = confluenceHtmlToMarkdown(
      '<div id="main-content"><ac:image ac:height="250"><ri:attachment ri:filename="pic.png"/></ac:image></div>', 'T')
    expect(degraded.map((d) => d.detail ?? '').join(' ')).toContain('pic.png')
  })

  it('reports an inline storage element inside a sentence', () => {
    const { markdown, degraded } = confluenceHtmlToMarkdown(
      '<div id="main-content"><p>See <ac:link><ri:page ri:content-title="Other"/>the other page</ac:link> for more.</p></div>', 'T')
    expect(degraded.length, 'the link is declared').toBeGreaterThan(0)
    expect(degraded.map((d) => d.detail ?? '').join(' ')).toMatch(/ac:link/)
    expect(markdown, 'and the sentence still reads').toContain('for more')
    expect(markdown, 'without a block marker cutting it in half').not.toContain('[Confluence storage format: ac:link]')
  })

  it('says it once per page, however many times the markup repeats', () => {
    const body = Array.from({ length: 12 }, () => '<p><ac:link>x</ac:link></p>').join('')
    const { degraded } = confluenceHtmlToMarkdown(`<div id="main-content">${body}</div>`, 'T')
    expect(degraded.filter((d) => (d.detail ?? '').includes('ac:link')), 'one row, not twelve').toHaveLength(1)
  })

  it('reports nothing for a clean HTML export', () => {
    const { degraded } = confluenceHtmlToMarkdown(PAGE_HTML, 'Runbook')
    expect(degraded.map((d) => d.what).join(' '), 'nothing here is storage format')
      .not.toMatch(/storage-format/)
  })

  it('still imports the archive and returns the report to the caller', async () => {
    await freshSpace()
    const report = await importArchive(
      { db, fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() },
      zipSync({
        'index.html': strToU8('<html><body>nav</body></html>'),
        'Clean.html': strToU8('<html><body><div id="main-content"><h1>Clean</h1><p>ordinary page</p></div></body></html>'),
        'Legacy.html': strToU8('<html><body><div id="main-content"><h1>Legacy</h1><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">ENG-7</ac:parameter></ac:structured-macro></div></body></html>'),
      }),
      { tenantId: TENANT, spaceId: SPACE, userId: USER, plan: 'free' },
    )
    expect(report.pagesCreated, 'the clean page is not punished for its neighbour').toBeGreaterThanOrEqual(2)
    expect(report.degraded.some((d) => d.node === 'Legacy' && (d.detail ?? '').includes('jira')),
      `the report names it :: ${JSON.stringify(report.degraded)}`).toBe(true)
    expect(await bodyOfPage('Legacy'), 'and the value survives in the body').toContain('ENG-7')
    expect(await bodyOfPage('Clean'), 'the neighbour is intact').toContain('ordinary page')
  }, 300_000)
})
