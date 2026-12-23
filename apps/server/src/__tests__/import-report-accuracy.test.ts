// Import accuracy on realistic exports: the page body, the import report, attachment ownership and
// Confluence emoticons.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { importArchive, type ImportReport } from '../import/index.js'
import { confluenceHtmlToMarkdown } from '../import/confluence.js'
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

/** Every attachment row with the title of its page, which is what deletion follows. */
async function attachmentOwners(): Promise<{ name: string; page: string }[]> {
  return admin<{ name: string; page: string }[]>`
    SELECT a.filename AS name, p.title AS page
    FROM attachments a JOIN pages p ON p.id = a.page_id
    WHERE a.tenant_id = ${TENANT} ORDER BY a.filename`
}

beforeAll(async () => {
  const t = await privateTenant(admin, 'impaccuracy')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
  const [space] = await db.sql<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Report accuracy') RETURNING id`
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
  // Release the connection before closing the pool, or teardown hangs.
  await db?.release()
  await dispose?.()
  await admin.end()
  await pool.end()
})

describe("vault import skips the editor's settings", () => {
  it('ignores .obsidian/ for attachments as well as pages', async () => {
    await fresh()
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7])
    const report = await run({
      'Home.md': strToU8('# Home\n\n![[diagram.png]]\n'),
      'attachments/diagram.png': png,
      // `.obsidian/` holds the editor's own settings and is not content.
      '.obsidian/app.json': strToU8('{"promptDelete":false}'),
      '.obsidian/workspace.json': strToU8('{"main":{}}'),
      '.obsidian/themes/Minimal/theme.css': strToU8('body{}'),
      '.trash/Deleted note.md': strToU8('# Deleted\n'),
    })
    expect(report.attachmentsImported, 'only the picture is imported').toBe(1)
    const owners = await attachmentOwners()
    expect(owners.map((o) => o.name)).toEqual(['diagram.png'])
    // The reported count must match what was imported.
    expect(owners).toHaveLength(report.attachmentsImported)
  }, 300_000)
})

describe('the report lists only real losses', () => {
  it('a Notion cross-link that resolves is not reported as a missing attachment', async () => {
    await fresh()
    const hexA = '1b2c3d4e5f60718293a4b5c6d7e8f902'
    const hexB = '2c3d4e5f60718293a4b5c6d7e8f90213'
    const report = await run({
      [`Home ${hexA}.md`]: strToU8(`# Home\n\nRead the [Roadmap](Roadmap%20${hexB}.md).\n`),
      [`Roadmap ${hexB}.md`]: strToU8('# Roadmap\n\nQ3 things.\n'),
    })
    // The link resolves in the body.
    expect(await bodyOf('Home'), 'the cross-link is rewritten to a page link').toMatch(/\/p\/[0-9a-f-]{8}/)
    // So the report must not list it as missing.
    const invented = report.degraded.filter((d) => d.code === 'attachmentLinkMissing')
    expect(invented, `no degradation reported ::  ${JSON.stringify(report.degraded)}`).toHaveLength(0)
  }, 300_000)

  it('a dead Notion link is counted once, as a dead cross-link', async () => {
    await fresh()
    const hexA = '3d4e5f60718293a4b5c6d7e8f9021324'
    const report = await run({
      [`Home ${hexA}.md`]: strToU8('# Home\n\nSee [Archive](Archive%2000000000000000000000000000000000.md).\n'),
    })
    expect(report.deadCrossLinks, 'counted as a dead cross-link').toBeGreaterThan(0)
    // It must not also be reported as a missing attachment.
    expect(report.degraded.filter((d) => d.code === 'attachmentLinkMissing'),
      `not also reported as degraded ::  ${JSON.stringify(report.degraded)}`).toHaveLength(0)
  }, 300_000)

  it('a missing file is still reported', async () => {
    // A link to a file the archive does not contain is still reported.
    await fresh()
    const report = await run({
      'Home.md': strToU8('# Home\n\nHere is the [paper](attachments/paper.pdf).\n'),
    })
    expect(report.degraded.map((d) => d.code), `missing file reported ::  ${JSON.stringify(report.degraded)}`)
      .toContain('attachmentLinkMissing')
  }, 300_000)
})

describe('attachments belong to the page that uses them', () => {
  it('attaches a shared file to the referencing page, not the first page', async () => {
    await fresh()
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const pdf = strToU8('%PDF-1.4 not really')
    const report = await run({
      // `AAA` sorts first and references nothing, so it must not own the files (deleting it would
      // delete them).
      'AAA.html': strToU8('<html><body><div id="main-content"><h1>AAA</h1><p>no picture here</p></div></body></html>'),
      'Runbook.html': strToU8('<html><body><div id="main-content"><h1>Runbook</h1>'
        + '<p><img src="attachments/pic.png" alt="pic"></p>'
        + '<p><a href="attachments/paper.pdf">paper</a></p></div></body></html>'),
      'attachments/pic.png': png,
      'attachments/paper.pdf': pdf,
    })
    expect(report.attachmentsImported).toBe(2)
    const owners = await attachmentOwners()
    expect(owners, `both files belong to the referencing page ::  ${JSON.stringify(owners)}`).toEqual([
      { name: 'paper.pdf', page: 'Runbook' },
      { name: 'pic.png', page: 'Runbook' },
    ])
    // The body's image link is rewritten too.
    const body = await bodyOf('Runbook')
    expect(body, 'the image resolves').toMatch(/wks-attachment:/)
    expect(body, 'no archive-relative path survives').not.toContain('attachments/pic.png')
  }, 300_000)

  it('a file nobody references still arrives, rather than being dropped', async () => {
    // A vault may hold images no note embeds yet.
    await fresh()
    const report = await run({
      'Home.md': strToU8('# Home\n\nNothing embedded.\n'),
      'attachments/orphan.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]),
    })
    expect(report.attachmentsImported).toBe(1)
    expect((await attachmentOwners()).map((o) => o.name)).toEqual(['orphan.png'])
  }, 300_000)
})

describe('Confluence emoticons become Unicode characters', () => {
  it('maps the known set to Unicode without reporting a loss', () => {
    const { markdown, degraded } = confluenceHtmlToMarkdown(
      '<div id="main-content"><p>nice <img class="emoticon" src="/images/icons/emoticons/smile.png" alt="smile"/>'
      + ' <img class="emoticon" src="/images/icons/emoticons/check.png" alt="tick"/></p></div>', 'T')
    expect(markdown, 'emoji character').toContain('🙂')
    expect(markdown).toContain('✅')
    // Shortcodes are not rendered, so `:smile:` would show as text.
    expect(markdown, 'no shortcode left').not.toContain(':smile:')
    expect(markdown, 'no link to the source instance').not.toContain('/images/icons/')
    expect(degraded, `nothing reported ::  ${JSON.stringify(degraded)}`).toHaveLength(0)
  })

  it('an unknown emoticon falls back to its name and is reported', () => {
    // An unknown name is a loss and is reported.
    const { markdown, degraded } = confluenceHtmlToMarkdown(
      '<div id="main-content"><p><img class="emoticon" src="/images/icons/emoticons/party-parrot.png" alt="party-parrot"/></p></div>', 'T')
    expect(markdown).toContain(':party-parrot:')
    expect(degraded.map((d) => d.code)).toContain('emojiReplacedByName')
  })

  // Confluence also exports the alt already wrapped in colons. Both spellings must give the same
  // result.
  it.each([
    ['bare', 'smile', 'party-parrot'],
    ['colon-wrapped', ':smile:', ':party-parrot:'],
  ])('reads a %s alt the same way', (_shape, mapped, unmapped) => {
    const hit = confluenceHtmlToMarkdown(
      `<div id="main-content"><p><img class="emoticon" src="/images/icons/emoticons/smile.png" alt="${mapped}"/></p></div>`, 'T')
    expect(hit.markdown, 'known name maps in either spelling').toContain('🙂')
    expect(hit.markdown, 'no colons left').not.toContain(':')
    expect(hit.degraded, `nothing reported ::  ${JSON.stringify(hit.degraded)}`).toHaveLength(0)

    const miss = confluenceHtmlToMarkdown(
      `<div id="main-content"><p><img class="emoticon" src="/images/icons/emoticons/party-parrot.png" alt="${unmapped}"/></p></div>`, 'T')
    expect(miss.markdown, 'fallback has one pair of colons').toContain(':party-parrot:')
    expect(miss.markdown, 'no doubled colons').not.toContain('::')
    // The report names the emoji the user will look for, so it carries the bare name too.
    expect(miss.degraded.map((d) => d.params?.name)).toEqual(['party-parrot'])
  })

  // Confluence Cloud serves emoji from a CDN, outside `/images/icons/emoticons/`.
  it('a remote CDN emoji is still converted', () => {
    const { markdown, degraded } = confluenceHtmlToMarkdown(
      '<div id="main-content"><p>Ship it <img class="emoji" alt=":smile:"'
      + ' src="https://pf-emoji-service--cdn.example.net/48x48/atlassian/smile.png"/></p></div>', 'T')
    expect(markdown, 'emoji character').toContain('🙂')
    expect(markdown, 'no remote link left').not.toContain('http')
    expect(degraded).toHaveLength(0)
  })

  it('a class-tagged picture included in the export stays an image', () => {
    // A relative src is a file inside the zip, so it survives the import.
    const { markdown } = confluenceHtmlToMarkdown(
      '<div id="main-content"><p><img class="emoji" alt="team-logo" src="attachments/team-logo.png"/></p></div>', 'T')
    expect(markdown).toContain('![team-logo](attachments/team-logo.png)')
  })

  it('an ordinary image is not touched by the emoticon rule', () => {
    const { markdown, degraded } = confluenceHtmlToMarkdown(
      '<div id="main-content"><img src="attachments/pic.png" alt="tick"/></div>', 'T')
    // The rule matches on the path. The alt text plays no part.
    expect(markdown).toContain('![tick](attachments/pic.png)')
    expect(degraded).toHaveLength(0)
  })
})
