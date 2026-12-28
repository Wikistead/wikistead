import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { unzipSync, strFromU8 } from 'fflate'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, check } from '@wikistead/authz'
import { LogicalStorageDriver } from '../storage/index.js'
import { buildExport, buildSpaceExport, buildTenantExport, buildSelectionExport, SELECTION_EXPORT_CAP, MAX_EXPORT_BYTES, ExportTooLargeError } from '../export/index.js'
import { buildHtmlExport } from '../render/html-export.js'
import { resolveAnonymousListSnapshot } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

let db: TenantDb
// ids
const SPACE = 'exp-space'
const ROOT = 'exp-root', CHILD = 'exp-child', HIDDEN = 'exp-hidden', OTHER = 'exp-other', XSS = 'exp-xss', DEGRADE = 'exp-degrade'
// A page whose body is a dynamic `:::children` list, over one viewable and one unviewable child.
const LISTS = 'exp-lists', LIST_OK = 'exp-list-ok', LIST_SECRET = 'exp-list-secret'
const ATT = 'exp-att-ok', FORBIDDEN_ATT = 'exp-att-forbidden'
const USER = 'exp-user'

const ydoc = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))
const grants = [
  { user: `user:${USER}`, relation: 'view_direct', object: `page:${ROOT}` },
  { user: `user:${USER}`, relation: 'view_direct', object: `page:${CHILD}` },
  { user: `user:${USER}`, relation: 'view_direct', object: `page:${XSS}` },
  { user: `user:${USER}`, relation: 'view_direct', object: `page:${DEGRADE}` },
  { user: `user:${USER}`, relation: 'view_direct', object: `page:${LISTS}` },
  { user: `user:${USER}`, relation: 'view_direct', object: `page:${LIST_OK}` },
  // NOTE: no grant for LIST_SECRET → it must not reach the exported list.
  // NOTE: no grants for HIDDEN or OTHER → not viewable by USER.
]

async function putObject(key: string) {
  const url = await storage.presignPut(key, { contentType: 'image/png', ttlSeconds: 300 })
  const r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: PNG })
  if (!r.ok) throw new Error(`PUT ${r.status}`)
}

beforeAll(async () => {
  await storage.ensureBucket()
  db = await acquireTenantDb(asTenant(TENANT))
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'Export Space') ON CONFLICT (id) DO NOTHING`
  const rootBody = `# Root page\n\n![diagram](wks-attachment:${ATT})\n\n![secret](wks-attachment:${FORBIDDEN_ATT})\n`
  // Export reads published_md and ignores the draft ydoc, so fixtures set both.
  const childBody = '## Child page body', hiddenBody = '## secret child body', otherBody = '## other'
  // Raw XSS in published markdown, including a <script> inside a `:::table` cell. The table macro emits
  // trusted HTML, so the final sanitizer must still strip it.
  const xssBody = [
    '# Hello',
    '',
    '<img src=x onerror="steal()">',
    '',
    '[link](javascript:alert(1))',
    '',
    ':::table',
    '| a | b |',
    '| - | - |',
    '| <script>alert(document.cookie)</script> | ok |',
    ':::',
    '',
  ].join('\n')
  await admin`INSERT INTO pages (id, tenant_id, space_id, parent_id, title, ydoc, published_md) VALUES
    (${ROOT},   ${TENANT}, ${SPACE}, NULL,    'Root Page',   ${ydoc(rootBody)},   ${rootBody}),
    (${CHILD},  ${TENANT}, ${SPACE}, ${ROOT}, 'Child Page',  ${ydoc(childBody)},  ${childBody}),
    (${HIDDEN}, ${TENANT}, ${SPACE}, ${ROOT}, 'Secret Child',${ydoc(hiddenBody)}, ${hiddenBody}),
    (${OTHER},  ${TENANT}, ${SPACE}, NULL,    'Other Page',  ${ydoc(otherBody)},  ${otherBody}),
    (${XSS},    ${TENANT}, ${SPACE}, NULL,    'XSS Page',    ${ydoc(xssBody)},    ${xssBody})
    ON CONFLICT (id) DO NOTHING`
  // A page with a degrading macro (plantuml renders to source server-side).
  const degradeBody = '# Diagram\n\n```plantuml\n@startuml\nA -> B\n@enduml\n```\n'
  await admin`INSERT INTO pages (id, tenant_id, space_id, parent_id, title, ydoc, published_md) VALUES
    (${DEGRADE}, ${TENANT}, ${SPACE}, NULL, 'Degrade Page', ${ydoc(degradeBody)}, ${degradeBody})
    ON CONFLICT (id) DO NOTHING`
  // A published `:::children` list with two published children, only one viewable by USER.
  const listsBody = '# Lists\n\n:::children\n:::\n'
  await admin`INSERT INTO pages (id, tenant_id, space_id, parent_id, title, ydoc, published_md, published_at) VALUES
    (${LISTS},       ${TENANT}, ${SPACE}, NULL,     'Lists Page',   ${ydoc(listsBody)}, ${listsBody}, now()),
    (${LIST_OK},     ${TENANT}, ${SPACE}, ${LISTS}, 'Visible Note', ${ydoc('ok')},      'ok',          now()),
    (${LIST_SECRET}, ${TENANT}, ${SPACE}, ${LISTS}, 'Secret Note',  ${ydoc('no')},      'no',          now())
    ON CONFLICT (id) DO NOTHING`
  // ATT belongs to ROOT (viewable). FORBIDDEN_ATT belongs to OTHER (not viewable).
  // ATT's filename is a zip-slip attempt.
  const k1 = `${TENANT}/exp/${ATT}.png`, k2 = `${TENANT}/exp/${FORBIDDEN_ATT}.png`
  await putObject(k1); await putObject(k2)
  await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status, size_bytes, confirmed_at) VALUES
    (${ATT},           ${TENANT}, ${ROOT},  '../../evil.png', 'image/png', ${k1}, 'confirmed', ${PNG.length}, now()),
    (${FORBIDDEN_ATT}, ${TENANT}, ${OTHER}, 'secret.png',     'image/png', ${k2}, 'confirmed', ${PNG.length}, now())
    ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, grants)
})

afterAll(async () => {
  await deleteTuples(fgaClient, grants).catch(() => {})
  await admin`DELETE FROM attachments WHERE tenant_id = ${TENANT} AND id LIKE 'exp-att%'`.catch(() => {})
  await admin`DELETE FROM pages WHERE id IN (${ROOT}, ${CHILD}, ${HIDDEN}, ${OTHER}, ${XSS}, ${DEGRADE}, ${LIST_OK}, ${LIST_SECRET}, ${LISTS})`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
})

describe('buildExport', () => {
  it('returns null when the root is not viewable (→ 404)', async () => {
    expect(await buildExport(db, fgaClient, storage, { userId: 'nobody-xyz', rootId: ROOT })).toBeNull()
  })

  it('exports the view-authorized subtree, omitting unviewable subpages (no leak)', async () => {
    const res = await buildExport(db, fgaClient, storage, { userId: USER, rootId: ROOT })
    expect(res!.filename).toMatch(/\.zip$/)
    const entries = Object.keys(unzipSync(res!.body))
    // Root and viewable child are present. The secret child is absent, and its title never appears.
    expect(entries.filter((e) => e.endsWith('index.md')).length).toBe(2) // root + child only
    expect(entries.join('\n')).toContain('Child Page')
    expect(entries.join('\n')).not.toContain('Secret Child')
  })

  it('bundles authorized images by relative path, with the getObject auth boundary', async () => {
    const res = await buildExport(db, fgaClient, storage, { userId: USER, rootId: ROOT })
    const zip = unzipSync(res!.body)
    const rootKey = Object.keys(zip).find((k) => k.endsWith('/index.md') && /Root/.test(k))!
    const rootMd = strFromU8(zip[rootKey]!)
    // The authorized image is rewritten to a relative path and its bytes are bundled.
    expect(rootMd).toContain(`images/${ATT}.png`)
    expect(Object.keys(zip).some((k) => k.endsWith(`images/${ATT}.png`))).toBe(true)
    // FORBIDDEN_ATT belongs to a non-viewable page → not bundled, ref left untouched.
    expect(Object.keys(zip).some((k) => k.includes(FORBIDDEN_ATT))).toBe(false)
    expect(rootMd).toContain(`wks-attachment:${FORBIDDEN_ATT}`)
    // no presigned URL leaked in any markdown entry.
    for (const [name, bytes] of Object.entries(zip)) {
      if (name.endsWith('.md')) expect(strFromU8(bytes)).not.toMatch(/https?:\/\/|X-Amz-/i)
    }
  })

  it('refuses a file larger than an export may be without reading it', async () => {
    const [{ size_bytes: before }] = await admin<{ size_bytes: string }[]>`SELECT size_bytes FROM attachments WHERE id = ${ATT}`
    await admin`UPDATE attachments SET size_bytes = ${MAX_EXPORT_BYTES + 1} WHERE id = ${ATT}`
    const read: string[] = []
    const watched = Object.assign(Object.create(storage) as LogicalStorageDriver, {
      getObject: async (key: string) => { read.push(key); return storage.getObject(key) },
    })
    try {
      await expect(buildExport(db, fgaClient, watched, { userId: USER, rootId: ROOT })).rejects.toBeInstanceOf(ExportTooLargeError)
      expect(read).toEqual([])
    } finally { await admin`UPDATE attachments SET size_bytes = ${before!} WHERE id = ${ATT}` }
  })

  it('sanitizes zip entry names (zip-slip) so no ".." survives a malicious attachment filename', async () => {
    const res = await buildExport(db, fgaClient, storage, { userId: USER, rootId: ROOT })
    const entries = Object.keys(unzipSync(res!.body))
    expect(entries.every((e) => !e.includes('..'))).toBe(true)
    // the "../../evil.png" attachment became images/<id>.png
    expect(entries.some((e) => e.endsWith(`images/${ATT}.png`))).toBe(true)
  })

  it('a lone page with no images exports as a plain .md', async () => {
    const res = await buildExport(db, fgaClient, storage, { userId: USER, rootId: CHILD })
    expect(res!.filename).toMatch(/\.md$/)
    expect(res!.contentType).toContain('text/markdown')
    expect(strFromU8(res!.body)).toContain('Child page body')
  })

  // The manifest lists exported pages only, so it cannot leak titles of view-filtered pages.
  it('writes manifest.json (oldId, dir, title, published) without view-filtered pages', async () => {
    const res = await buildExport(db, fgaClient, storage, { userId: USER, rootId: ROOT })
    const zip = unzipSync(res!.body)
    expect(Object.keys(zip)).toContain('manifest.json')
    const manifest = JSON.parse(strFromU8(zip['manifest.json']!)) as { formatVersion: number; pages: { oldId: string; dir: string; title: string; published: boolean }[] }
    expect(manifest.formatVersion).toBe(1)
    const byId = new Map(manifest.pages.map((p) => [p.oldId, p]))
    // the two viewable pages are mapped with exact titles + their zip dir.
    expect(byId.get(ROOT)).toMatchObject({ title: 'Root Page', published: true })
    expect(byId.get(CHILD)).toMatchObject({ title: 'Child Page', published: true })
    expect(byId.get(ROOT)!.dir).toBe(Object.keys(zip).find((k) => k.endsWith('/index.md') && /Root/.test(k))!.replace(/\/index\.md$/, ''))
    // the unviewable secret child is absent from the manifest too.
    expect(byId.has(HIDDEN)).toBe(false)
    expect(strFromU8(zip['manifest.json']!)).not.toContain('Secret Child')
  })
})

// Space and tenant ZIP export. Covers the space `view` gate (404) and view filtering across spaces.
// SPACE_USER is a separate space viewer so the page-grant fixtures stay intact.
describe('buildSpaceExport / buildTenantExport', () => {
  const SPACE_USER = 'exp-user2', SPACE2 = 'exp-space2', PAGE2 = 'exp-p2'
  // A space viewer must not be able to export a private or restricted page in that space.
  const PRIV = 'exp-priv', REST = 'exp-rest'
  const spaceGrants = [
    { user: `user:${SPACE_USER}`, relation: 'viewer', object: `space:${SPACE}` }, // views SPACE only and has no access to SPACE2
    // Link fixture pages to their space so `viewer from space` inheritance resolves.
    ...[ROOT, CHILD, HIDDEN, OTHER, XSS, DEGRADE, PRIV, REST].map((id) => ({ user: `space:${SPACE}`, relation: 'space', object: `page:${id}` })),
    { user: `space:${SPACE2}`, relation: 'space', object: `page:${PAGE2}` },
    // PRIV is private (the user:* / share_link:* marker pair, as written by setPagePrivate).
    { user: 'user:*', relation: 'private', object: `page:${PRIV}` },
    { user: 'share_link:*', relation: 'private', object: `page:${PRIV}` },
    // REST is restricted for SPACE_USER specifically (deny wins over the space grant).
    { user: `user:${SPACE_USER}`, relation: 'restricted', object: `page:${REST}` },
  ]
  beforeAll(async () => {
    await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE2}, ${TENANT}, 'Second Space') ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO pages (id, tenant_id, space_id, parent_id, title, ydoc, published_md) VALUES
      (${PAGE2}, ${TENANT}, ${SPACE2}, NULL, 'Second Space Page', ${ydoc('## second')}, '## second space body'),
      (${PRIV},  ${TENANT}, ${SPACE},  NULL, 'Private Page',      ${ydoc('## private')}, '## private body'),
      (${REST},  ${TENANT}, ${SPACE},  NULL, 'Restricted Page',   ${ydoc('## restricted')}, '## restricted body')
      ON CONFLICT (id) DO NOTHING`
    await writeTuples(fgaClient, spaceGrants)
  })
  afterAll(async () => {
    await deleteTuples(fgaClient, spaceGrants).catch(() => {})
    await admin`DELETE FROM pages WHERE id IN (${PAGE2}, ${PRIV}, ${REST})`.catch(() => {})
    await admin`DELETE FROM spaces WHERE id = ${SPACE2}`.catch(() => {})
  })

  // Selection export uses the same per-page `view` gate. Unviewable pages are omitted and never
  // reported as errors, which would confirm they exist.
  it('buildSelectionExport bundles only the selected pages, with their subtree', async () => {
    const res = await buildSelectionExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE, pageIds: [ROOT] })
    const entries = Object.keys(unzipSync(res!.body)).join('\n')
    expect(res!.filename).toBe('Export Space-selection.zip')
    expect(entries, 'the selected root and its viewable child are in').toMatch(/Root Page/)
    expect(entries, 'a page that was not selected stays out').not.toMatch(/Second Space Page/)
  })

  it('buildSelectionExport omits a selected page the caller cannot view (private / restricted)', async () => {
    const res = await buildSelectionExport(db, fgaClient, storage, {
      userId: SPACE_USER, spaceId: SPACE, pageIds: [ROOT, PRIV, REST],
    })
    const entries = Object.keys(unzipSync(res!.body)).join('\n')
    expect(entries, 'the viewable selection is exported').toMatch(/Root Page/)
    // The space grant reaches neither a private nor a restricted page.
    expect(entries, 'the private page is not in the archive').not.toMatch(/Private Page/)
    expect(entries, 'the restricted page is not in the archive').not.toMatch(/Restricted Page/)
  })

  it('buildSelectionExport ignores foreign-space ids and 404s an unviewable space', async () => {
    // Grant a direct view of PAGE2 so that only the space_id filter keeps it out of this archive.
    const crossGrant = [{ user: `user:${SPACE_USER}`, relation: 'view_direct', object: `page:${PAGE2}` }]
    await writeTuples(fgaClient, crossGrant).catch(() => {})
    try {
      expect(await check(fgaClient, `user:${SPACE_USER}`, 'view', { type: 'page', id: PAGE2 }),
        'the caller can view it, so the view gate is not what excludes it').toBe(true)
      const res = await buildSelectionExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE, pageIds: [PAGE2] })
      expect(Object.keys(unzipSync(res!.body)), 'an id outside this space contributes nothing').toEqual([])
      expect(await buildSelectionExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE2, pageIds: [PAGE2] }),
        'a space the caller cannot view is a uniform 404').toBeNull()
    } finally {
      // Revoke it again: later cases check what SPACE_USER can reach.
      await deleteTuples(fgaClient, crossGrant).catch(() => {})
    }
  })

  it('buildSelectionExport enforces the selection cap', async () => {
    const tooMany = Array.from({ length: SELECTION_EXPORT_CAP + 1 }, (_, i) => `sel-${i}`)
    await expect(buildSelectionExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE, pageIds: tooMany }))
      .rejects.toMatchObject({ statusCode: 400, reason: 'too_many' })
  })

  it('buildSpaceExport returns null (→ 404) when the space is not viewable', async () => {
    expect(await buildSpaceExport(db, fgaClient, storage, { userId: 'nobody-xyz', spaceId: SPACE })).toBeNull()
    // SPACE_USER can view SPACE but not SPACE2.
    expect(await buildSpaceExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE2 })).toBeNull()
  })

  it('buildSpaceExport bundles the viewable space as one ZIP (named for the space)', async () => {
    const res = await buildSpaceExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE })
    expect(res!.filename).toBe('Export Space.zip')
    const entries = Object.keys(unzipSync(res!.body)).join('\n')
    // space viewer sees every page in the space → all roots + children present (multiple top-level dirs).
    expect(entries).toContain('Root Page')
    expect(entries).toContain('Child Page')
    expect(entries).toContain('Other Page')
    // and nothing from the other space (that's a different export).
    expect(entries).not.toContain('Second Space Page')
  })

  it('omits private and restricted pages from a space export, even for a space viewer', async () => {
    const res = await buildSpaceExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE })
    const entries = Object.keys(unzipSync(res!.body)).join('\n')
    // The per-node view check applies on top of the space-level access.
    expect(entries).not.toContain('Private Page')
    expect(entries).not.toContain('Restricted Page')
    // A normal page in the same space is still present.
    expect(entries).toContain('Root Page')
  })

  it('buildTenantExport includes only the spaces the caller can view', async () => {
    const res = await buildTenantExport(db, fgaClient, storage, { userId: SPACE_USER })
    expect(res.filename).toBe('workspace.zip')
    const entries = Object.keys(unzipSync(res.body)).join('\n')
    // SPACE (viewable) is present under its own directory, and SPACE2 (not viewable) is absent.
    expect(entries).toContain('Export Space/Root Page')
    expect(entries).not.toContain('Second Space')
    expect(entries).not.toContain(PAGE2)
  })

  it('buildTenantExport with nothing viewable is an empty archive with no manifest', async () => {
    const res = await buildTenantExport(db, fgaClient, storage, { userId: 'nobody-xyz' })
    const entries = Object.keys(unzipSync(res.body))
    expect(entries.length).toBe(0) // not even the manifest
  })

  // The manifest is built from the same view-filtered tree.
  it('the space export manifest omits private and restricted pages', async () => {
    const res = await buildSpaceExport(db, fgaClient, storage, { userId: SPACE_USER, spaceId: SPACE })
    const zip = unzipSync(res!.body)
    const manifest = JSON.parse(strFromU8(zip['manifest.json']!)) as { pages: { title: string }[] }
    const titles = manifest.pages.map((p) => p.title)
    expect(titles).toContain('Root Page')
    expect(titles).not.toContain('Private Page')
    expect(titles).not.toContain('Restricted Page')
  })
})

// Single-page HTML export. Authz matches the Markdown export, and output goes through the final sanitizer.
describe('buildHtmlExport', () => {
  it('returns null when the page is not viewable (→ 404)', async () => {
    expect(await buildHtmlExport(db, fgaClient, { userId: 'nobody-xyz', pageId: ROOT })).toBeNull()
  })

  it('does not export a page the user cannot view', async () => {
    expect(await buildHtmlExport(db, fgaClient, { userId: USER, pageId: OTHER })).toBeNull()
    expect(await buildHtmlExport(db, fgaClient, { userId: USER, pageId: HIDDEN })).toBeNull()
  })

  // An unpublished page has nothing to export. A title-only document would also stop print from falling
  // back to the live page for drafts.
  it('a page that was never published is absent, not an empty document', async () => {
    const DRAFT = 'exp-draft-only'
    await admin`INSERT INTO pages (id, tenant_id, space_id, parent_id, title, ydoc, published_md, published_at) VALUES
      (${DRAFT}, ${TENANT}, ${SPACE}, NULL, 'Draft Only', ${ydoc('typed but never published')}, NULL, NULL)
      ON CONFLICT (id) DO NOTHING`
    const tuple = [{ user: `user:${USER}`, relation: 'view_direct', object: `page:${DRAFT}` }]
    await writeTuples(fgaClient, tuple)
    try {
      expect(await buildHtmlExport(db, fgaClient, { userId: USER, pageId: DRAFT })).toBeNull()
    } finally {
      await deleteTuples(fgaClient, tuple).catch(() => {})
      await admin`DELETE FROM pages WHERE id = ${DRAFT}`.catch(() => {})
    }
  })

  it('renders a viewable page to an HTML document from its published content', async () => {
    const res = await buildHtmlExport(db, fgaClient, { userId: USER, pageId: CHILD })
    expect(res!.contentType).toContain('text/html')
    expect(res!.filename).toMatch(/\.html$/)
    expect(res!.body).toContain('<!doctype html>')
    expect(res!.body).toContain('Child page body') // the published_md was rendered
  })

  // The export is self-contained, so the document needs its own rule for the align wrapper.
  it('keeps and styles an aligned block in the export document', async () => {
    const [before] = await admin<[{ published_md: string | null }]>`SELECT published_md FROM pages WHERE id = ${CHILD}`
    await admin`UPDATE pages SET published_md = ${':::table{align=right}\n<table><tbody><tr><td>x</td></tr></tbody></table>\n:::\n'} WHERE id = ${CHILD}`
    try {
      const res = await buildHtmlExport(db, fgaClient, { userId: USER, pageId: CHILD })
      const doc = res!.body
      // The wrapper survives sanitizing
      expect(doc, 'the align wrapper survives sanitize').toContain('class="cm-lp-align-right"')
      // and the document styles it.
      expect(doc, 'the export stylesheet aligns it').toContain('.cm-lp-align-right{display:flex;flex-direction:column;align-items:flex-end;}')
      expect(doc).toContain('.cm-lp-align-left{display:flex;flex-direction:column;align-items:flex-start;}')

      // An aligned mermaid fence is not rendered server-side. It stays a <pre>, without a fidelity badge.
      await admin`UPDATE pages SET published_md = ${'```mermaid align=left\nflowchart TD\n  A-->B\n```\n'} WHERE id = ${CHILD}`
      const diagram = (await buildHtmlExport(db, fgaClient, { userId: USER, pageId: CHILD }))!.body
      expect(diagram, 'the diagram fence is aligned too').toContain('class="cm-lp-align-left"')
      expect(diagram).toContain('<pre class="mermaid">')
      // Check the body only: the stylesheet always defines .wks-fidelity-degrade.
      expect(diagram.split('</head>')[1] ?? '', 'and wears no badge').not.toContain('wks-fidelity')
    } finally {
      await admin`UPDATE pages SET published_md = ${before!.published_md} WHERE id = ${CHILD}`
    }
  })

  // A callout's `[label]` is its title, and server rendering must keep it as escaped text.
  it('a callout keeps its [label] as a title in the export, escaped', async () => {
    const [before] = await admin<[{ published_md: string | null }]>`SELECT published_md FROM pages WHERE id = ${CHILD}`
    await admin`UPDATE pages SET published_md = ${':::note[Deploy checklist]\nremember the migration\n:::\n\n:::tip[<img src=x onerror=alert(1)>]\nescaped\n:::\n'} WHERE id = ${CHILD}`
    try {
      const doc = (await buildHtmlExport(db, fgaClient, { userId: USER, pageId: CHILD }))!.body
      expect(doc, 'the label survives as the callout title').toContain('<div class="callout-title">Deploy checklist</div>')
      expect(doc, 'the export styles that title').toContain('.callout-title{')
      expect(doc, 'the body is still rendered').toContain('remember the migration')
      // The label is text, never markup.
      expect(doc).not.toContain('<img src=x')
      expect(doc).toContain('&lt;img src=x')
    } finally {
      await admin`UPDATE pages SET published_md = ${before!.published_md} WHERE id = ${CHILD}`
    }
  })

  it('ships the editor-matching stylesheet so the export looks like the app', async () => {
    const res = await buildHtmlExport(db, fgaClient, { userId: USER, pageId: CHILD })
    const css = res!.body
    // callouts match the editor: per-type colour and a masked icon
    expect(css).toContain('.callout-warning')
    expect(css).toContain('--callout-warning')
    expect(css).toContain('mask:var(--cb-icon)')
    // headings match the editor sizes and colour
    expect(css).toContain('.wks-export h1{font-size:1.8em}')
    expect(css).toContain('--head') // heading colour token
    // The document is always light: a downloaded file should look the same whatever the recipient's OS
    // theme is, on screen and in print.
    expect(css).not.toContain('prefers-color-scheme:dark')
    expect(css).toContain('color-scheme:light;')
    // The app prints this document, so it needs its own print rules (full sheet width, compact margin).
    expect(css).toContain('@page{margin:14mm;}')
    expect(css).toContain('@media print')
    expect(css).toContain('.wks-export{max-width:none')
  })

  it('neutralises raw XSS from published_md end-to-end', async () => {
    const res = await buildHtmlExport(db, fgaClient, { userId: USER, pageId: XSS })
    const html = res!.body
    const lc = html.toLowerCase()
    expect(html).toContain('Hello') // benign content survives
    // No executable script tag anywhere, including from the table cell.
    expect(lc).not.toContain('<script')
    expect(html).not.toContain('document.cookie')
    // Raw inline HTML from markdown is escaped to text.
    expect(lc).not.toContain('<img src=x onerror')
    // The renderer's scheme allowlist drops `javascript:` links.
    expect(lc).not.toContain('javascript:')
  })

  // `:::tagged` and `:::children` are resolved client-side in the app, so the export (also used for
  // printing) resolves them itself, filtered by what the exporting user can view.
  it('resolves a dynamic :::children list for the exporting viewer, viewable pages only', async () => {
    const res = await buildHtmlExport(db, fgaClient, { userId: USER, pageId: LISTS })
    const body = (res!.body.split('</head>')[1] ?? '')
    expect(body, 'the viewable child is listed, as a link').toContain('Visible Note')
    expect(body).toContain(`href="/p/${LIST_OK}"`)
    expect(body, 'an unviewable child never appears').not.toContain('Secret Note')
    expect(body).not.toContain(LIST_SECRET)
    expect(body, 'the directive itself is gone, not passed through as text').not.toContain(':::children')
  })

  // The public surface must keep resolving these lists as anonymous, while export resolves them for
  // the viewer.
  it('the public resolution stays anonymous while the export resolves for the viewer', async () => {
    const exported = (await buildHtmlExport(db, fgaClient, { userId: USER, pageId: LISTS }))!.body
    expect(exported, 'the member sees their viewable child').toContain('Visible Note')
    const anon = await resolveAnonymousListSnapshot(db, fgaClient, { pageId: LISTS, name: 'children', body: '' })
    expect(anon.map((r) => r.title), 'the anonymous surface sees nothing without a public grant').toEqual([])
  })

  // The export carries no fidelity badge and no summary note. It should look like the screen.
  it('carries no fidelity badge and no summary note', async () => {
    const degraded = (await buildHtmlExport(db, fgaClient, { userId: USER, pageId: DEGRADE }))!.body
    expect(degraded).not.toContain('wks-fidelity')
    expect(degraded).not.toContain('data-fidelity')
    expect(degraded).not.toContain('wks-export-summary')
    expect(degraded).not.toContain('lower-fidelity')
    expect(degraded, 'the block itself still renders').toContain('plantuml')
    expect(degraded, 'and so does the prose around it').toContain('Diagram')
  })
})
