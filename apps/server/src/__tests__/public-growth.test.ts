// Public growth features: the sitemap and page meta cover only anonymously readable, published,
// indexable pages of this workspace; "copy to my workspace" copies only public content into a private
// draft, behind the destination's create gate and a rate limit. Real PG + FGA + storage.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, checkRelation } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, setSpacePublic } from '../routes/spaces.js'
import { createPage, publishPage, setPagePublic, setPagePrivate, trashPage } from '../routes/pages.js'
import { createShareLink } from '../routes/share-links.js'
import { copyPublicPage, parsePublicSource, rewriteAttachmentRefs, sourceNote, PUBLIC_COPY_MAX_PER_HOUR } from '../routes/public-copy.js'
import { articleJsonLd } from '../routes/public-shell.js'
import { attachmentVisibleToReader } from '../routes/attachments.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>`

let app: FastifyInstance
let A: PrivateTenant // the source workspace
let B: PrivateTenant // the viewer's own workspace (and "another workspace" for A's sitemap)
let dbA: TenantDb
let dbB: TenantDb
let spaceA: string, spacePubA: string, spaceB: string
// source pages (workspace A)
let noindexPage: string
let pubPage: string, memberPage: string, draftPage: string, trashedPage: string, openInSpace: string, privInSpace: string, shareOnlyPage: string, xssPage: string
let bPublicPage: string
// attachments
const attPublic = randomUUID() // on pubPage (public)
const attMember = randomUUID() // on memberPage (member-only)
const attOtherTenant = randomUUID() // workspace B's attachment, on B's public page
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const extraTuples: { user: string; relation: string; object: string }[] = []
const putKeys: string[] = []

const hostA = () => `${A.slug}.localhost`
const srcUrl = (id: string) => `http://${hostA()}/pub/${id}`

async function page(db: TenantDb, tenantId: string, spaceId: string, title: string, body: string, opts: { publish?: boolean; parentId?: string } = {}) {
  const p = await createPage(db, fgaClient, driver, { tenantId, spaceId, userId: 'dev-user', title, seedMarkdown: body, parentId: opts.parentId ?? null })
  if (opts.publish !== false) await publishPage(db, fgaClient, driver, app.storageDriver, { pageId: p.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
  return p.id
}

async function attach(tenantId: string, pageId: string, id: string) {
  const key = `${tenantId}/pages/${pageId}/${id}/pic.png`
  await app.storageDriver.putObject(key, PNG, 'image/png')
  putKeys.push(key)
  await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at, inline_kind)
              VALUES (${id}, ${tenantId}, ${pageId}, 'pic.png', 'image/png', ${PNG.byteLength}, ${key}, 'confirmed', now(), 'image')`
}

const ydocText = async (pageId: string): Promise<string> => {
  const [r] = await admin<{ ydoc: Buffer | null }[]>`SELECT ydoc FROM pages WHERE id = ${pageId}`
  const doc = new Y.Doc()
  if (r?.ydoc) Y.applyUpdate(doc, new Uint8Array(r.ydoc))
  return doc.getText('content').toString()
}
const pagesInB = async () => Number((await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM pages WHERE tenant_id = ${B.id}`)[0]!.n)

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pubgrowth-'))
  writeFileSync(join(dir, 'index.html'), FIXTURE)
  process.env.PUBLIC_SHELL_INDEX = join(dir, 'index.html')
  app = await buildApp()
  await app.ready()

  A = await privateTenant(admin, 'tpubgrowtha')
  B = await privateTenant(admin, 'tpubgrowthb')
  dbA = await acquireTenantDb(asTenant(A.id))
  dbB = await acquireTenantDb(asTenant(B.id))
  for (const t of [A, B]) {
    await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${t.id}, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = TRUE, public_copy_enabled = TRUE`
  }
  spaceA = (await createSpace(dbA, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name: 'growth-a' })).id
  spacePubA = (await createSpace(dbA, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name: 'growth-a-public' })).id
  spaceB = (await createSpace(dbB, fgaClient, { tenantId: B.id, userId: 'dev-user', plan: 'business', name: 'growth-b' })).id

  // B's own public page + attachment (the "other workspace" for the A-side assertions)
  bPublicPage = await page(dbB, B.id, spaceB, 'B public', 'b body')
  await setPagePublic(dbB, fgaClient, driver, { pageId: bPublicPage, tenantId: B.id, userId: 'dev-user' })
  await attach(B.id, bPublicPage, attOtherTenant)

  memberPage = await page(dbA, A.id, spaceA, 'Member only', 'member body')
  await attach(A.id, memberPage, attMember)
  pubPage = await page(dbA, A.id, spaceA, 'Growth Public',
    `# Hello\n\nIntro prose.\n\n![shot](wks-attachment:${attPublic})\n\n[secret file](wks-attachment:${attMember})\n\n![other](wks-attachment:${attOtherTenant}?align=left)\n`)
  await attach(A.id, pubPage, attPublic)
  await setPagePublic(dbA, fgaClient, driver, { pageId: pubPage, tenantId: A.id, userId: 'dev-user' })
  // a private child of the public page: never copied, never listed
  const privChild = await page(dbA, A.id, spaceA, 'Private child', 'child body', { parentId: pubPage })
  await setPagePrivate(dbA, fgaClient, driver, { pageId: privChild, tenantId: A.id, userId: 'dev-user' })

  // a draft carrying the public grant: public before publish
  draftPage = await page(dbA, A.id, spaceA, 'Draft public', 'draft body', { publish: false })
  extraTuples.push({ user: 'user:*', relation: 'view_base', object: `page:${draftPage}` })

  trashedPage = await page(dbA, A.id, spaceA, 'Trashed public', 'trashed body')
  await setPagePublic(dbA, fgaClient, driver, { pageId: trashedPage, tenantId: A.id, userId: 'dev-user' })
  await trashPage(dbA, fgaClient, driver, { pageId: trashedPage, userId: 'dev-user' })

  // a public, indexable space: one open page, one private page inside it
  await setSpacePublic(dbA, fgaClient, driver, { spaceId: spacePubA, tenantId: A.id, userId: 'dev-user' })
  await admin`UPDATE spaces SET noindex = FALSE WHERE id = ${spacePubA}`
  openInSpace = await page(dbA, A.id, spacePubA, 'Open in space', 'open body')
  privInSpace = await page(dbA, A.id, spacePubA, 'Private in space', 'private body')
  await setPagePrivate(dbA, fgaClient, driver, { pageId: privInSpace, tenantId: A.id, userId: 'dev-user' })

  // reachable only through a share link, which then expires
  shareOnlyPage = await page(dbA, A.id, spaceA, 'Share only', 'share body')
  await createShareLink(dbA, fgaClient, { tenantId: A.id, plan: 'business', userId: 'dev-user', resource: { type: 'page', id: shareOnlyPage }, capability: 'view', expiresInSeconds: 1 })

  xssPage = await page(dbA, A.id, spaceA, '</script><script>window.__ld=1</script>', 'x')
  await setPagePublic(dbA, fgaClient, driver, { pageId: xssPage, tenantId: A.id, userId: 'dev-user' })

  // Making a page public sets noindex. Turn it off for every fixture page, so each exclusion has its own
  // cause. Only the noindex case keeps it.
  await admin`UPDATE pages SET noindex = FALSE WHERE tenant_id = ${A.id}`
  noindexPage = await page(dbA, A.id, spaceA, 'Noindex public', 'noindex body')
  await setPagePublic(dbA, fgaClient, driver, { pageId: noindexPage, tenantId: A.id, userId: 'dev-user' })

  await writeTuples(fgaClient, extraTuples)
  await new Promise((r) => setTimeout(r, 1200)) // the share link is past its expiry from here on
}, 120_000)

afterAll(async () => {
  delete process.env.PUBLIC_SHELL_INDEX
  await deleteTuples(fgaClient, extraTuples).catch(() => {})
  for (const k of putKeys) await app.storageDriver.deleteObject(k).catch(() => {})
  await app?.close()
  await dbA?.release()
  await dbB?.release()
  await A?.dispose()
  await B?.dispose()
  await pool.end()
  await admin.end()
}, 60_000)

describe('fixture preconditions', () => {
  it('allows anonymous view of the public pages and no excluded one', async () => {
    const anon = (id: string) => checkRelation(fgaClient, 'user:anonymous', 'view', { type: 'page', id })
    expect(await anon(pubPage)).toBe(true)
    expect(await anon(openInSpace)).toBe(true)
    for (const id of [memberPage, trashedPage, privInSpace, shareOnlyPage]) expect(await anon(id), id).toBe(false)
    expect(await anon(draftPage), 'the draft has the public grant').toBe(true)
  })
})

describe('search engine metadata', () => {
  it('the sitemap lists the public published pages and the public space only', async () => {
    const r = await app.inject({ method: 'GET', url: '/sitemap.xml', headers: { host: hostA() } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain(`/pub/${pubPage}<`)
    expect(r.body).toContain(`/pub/${openInSpace}<`)
    expect(r.body).toContain(`/pub/space/${spacePubA}<`)
    for (const id of [memberPage, draftPage, trashedPage, privInSpace, shareOnlyPage, bPublicPage, spaceA, noindexPage]) expect(r.body, id).not.toContain(id)
  })

  it('robots honour the existing noindex setting: listed nowhere, and the shell says noindex', async () => {
    const r = await app.inject({ method: 'GET', url: `/pub/${noindexPage}`, headers: { host: hostA() } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain('<meta name="robots" content="noindex">')
    const ok = await app.inject({ method: 'GET', url: `/pub/${pubPage}`, headers: { host: hostA() } })
    expect(ok.body).not.toContain('name="robots"')
  })

  it('the excluded pages get the generic 404 shell (no title, no description, no JSON-LD)', async () => {
    const absent = await app.inject({ method: 'GET', url: '/pub/no-such-page', headers: { host: hostA() } })
    for (const id of [memberPage, draftPage, trashedPage, privInSpace, shareOnlyPage, bPublicPage]) {
      const r = await app.inject({ method: 'GET', url: `/pub/${id}`, headers: { host: hostA() } })
      expect(r.statusCode, id).toBe(404)
      expect(r.body, id).toBe(absent.body)
    }
  })

  it('a public page carries Twitter title/description and JSON-LD Article from the published row', async () => {
    const r = await app.inject({ method: 'GET', url: `/pub/${pubPage}`, headers: { host: hostA() } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain('<meta name="twitter:title" content="Growth Public">')
    expect(r.body).toContain('<meta name="twitter:description" content="Hello Intro prose.')
    const ld = /<script type="application\/ld\+json">([^<]*)<\/script>/.exec(r.body)?.[1]
    const data = JSON.parse(ld!)
    expect(data['@type']).toBe('Article')
    expect(data.headline).toBe('Growth Public')
    expect(data.url).toBe(`http://${hostA()}/pub/${pubPage}`)
    expect(typeof data.dateModified).toBe('string')
  })

  it('JSON-LD cannot be closed by a hostile title (no </script> reaches the document)', async () => {
    const r = await app.inject({ method: 'GET', url: `/pub/${xssPage}`, headers: { host: hostA() } })
    expect(r.body).not.toContain('<script>window.__ld')
    const ld = /<script type="application\/ld\+json">([^<]*)<\/script>/.exec(r.body)?.[1]
    expect(JSON.parse(ld!).headline).toBe('</script><script>window.__ld=1</script>')
    // pure: the escape covers every character that could end the element or start markup
    const out = articleJsonLd({ headline: '<&>\u2028', description: '', url: 'u', dateModified: null })
    const inner = out.slice('<script type="application/ld+json">'.length, -'</script>'.length)
    expect(inner).not.toMatch(/[<>&\u2028]/)
    expect(JSON.parse(inner).headline).toBe('<&>\u2028')
  })
})

describe('checks the source when copying to my workspace', () => {
  it('parsePublicSource accepts only http(s)://host/pub/<id>', () => {
    expect(parsePublicSource('https://a.example/pub/abc')).toEqual({ origin: 'https://a.example', host: 'a.example', pageId: 'abc' })
    for (const bad of ['javascript:alert(1)', 'https://a.example/p/abc', 'https://a.example/pub/space/abc', 'https://u:p@a.example/pub/abc', 'ftp://a.example/pub/abc', 42, '']) {
      expect(parsePublicSource(bad), String(bad)).toBeNull()
    }
  })

  it('every non-copyable source is the same 404 and creates nothing', async () => {
    const before = await pagesInB()
    const sources = [
      srcUrl(memberPage), srcUrl(draftPage), srcUrl(trashedPage), srcUrl(privInSpace), srcUrl(shareOnlyPage),
      srcUrl('no-such-page'),
      `http://${hostA()}/pub/${bPublicPage}`, // another workspace's page named on this workspace's host
      `http://nowhere-pubgrowth.localhost/pub/${pubPage}`, // a host this deployment does not serve
    ]
    for (const source of sources) {
      const r = await app.inject({ method: 'POST', url: '/public-copy', headers: B.H, payload: { source, spaceId: spaceB } })
      expect(r.statusCode, source).toBe(404)
      const p = await app.inject({ method: 'GET', url: `/public-copy/preview?source=${encodeURIComponent(source)}`, headers: B.AUTH })
      expect(p.statusCode, source).toBe(404)
    }
    expect(await pagesInB()).toBe(before)
  })

  it('copying or the web surface turned off at source refuses the same way', async () => {
    for (const col of ['public_copy_enabled', 'public_enabled'] as const) {
      await admin.unsafe(`UPDATE tenant_settings SET ${col} = FALSE WHERE tenant_id = $1`, [A.id])
      try {
        const r = await app.inject({ method: 'POST', url: '/public-copy', headers: B.H, payload: { source: srcUrl(pubPage), spaceId: spaceB } })
        expect(r.statusCode, col).toBe(404)
        const pub = await app.inject({ method: 'GET', url: `/public/pages/${pubPage}`, headers: { host: hostA() } })
        if (col === 'public_copy_enabled') expect(pub.json().copy.enabled).toBe(false)
      } finally {
        await admin.unsafe(`UPDATE tenant_settings SET ${col} = TRUE WHERE tenant_id = $1`, [A.id])
      }
    }
    const pub = await app.inject({ method: 'GET', url: `/public/pages/${pubPage}`, headers: { host: hostA() } })
    expect(pub.json().copy).toEqual({ enabled: true, accountSignInUrl: null })
  })
})

describe('copies the expected content to my workspace', () => {
  let copyId: string
  it('copies the published body as a creator-only draft, with a source note', async () => {
    const pv = await app.inject({ method: 'GET', url: `/public-copy/preview?source=${encodeURIComponent(srcUrl(pubPage))}`, headers: B.AUTH })
    expect(pv.statusCode).toBe(200)
    expect(pv.json().title).toBe('Growth Public')
    const r = await app.inject({ method: 'POST', url: '/public-copy', headers: B.H, payload: { source: srcUrl(pubPage), spaceId: spaceB, lang: 'ja' } })
    expect(r.statusCode).toBe(201)
    copyId = r.json().pageId
    const [row] = await admin<{ tenant_id: string; space_id: string; title: string; published_at: Date | null; parent_id: string | null }[]>`
      SELECT tenant_id, space_id, title, published_at, parent_id FROM pages WHERE id = ${copyId}`
    expect(row).toMatchObject({ tenant_id: B.id, space_id: spaceB, title: 'Growth Public', published_at: null, parent_id: null })
    const text = await ydocText(copyId)
    expect(text).toContain('Intro prose.')
    expect(text).toContain(`コピー元：[Growth Public](${srcUrl(pubPage)})`)
    // a draft: no space inheritance, so another member of B cannot see it
    expect(await checkRelation(fgaClient, 'user:someone-else-pubgrowth', 'view', { type: 'page', id: copyId })).toBe(false)
    // children are never copied (the private child included)
    expect(Number((await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM pages WHERE parent_id = ${copyId}`)[0]!.n)).toBe(0)
  })

  it('copies only public attachments and leaves just the label for the others', async () => {
    const text = await ydocText(copyId)
    const rows = await admin<{ id: string; tenant_id: string; status: string; s3_key: string }[]>`SELECT id, tenant_id, status, s3_key FROM attachments WHERE page_id = ${copyId}`
    expect(rows).toHaveLength(1)
    const copied = rows[0]!
    expect(copied.tenant_id).toBe(B.id)
    expect(copied.status).toBe('confirmed')
    expect(copied.s3_key.startsWith(`${B.id}/pages/${copyId}/`)).toBe(true)
    putKeys.push(copied.s3_key)
    expect(Buffer.from(await app.storageDriver.getObject(copied.s3_key)).equals(Buffer.from(PNG))).toBe(true)
    expect(text).toContain(`![shot](wks-attachment:${copied.id})`)
    for (const id of [attPublic, attMember, attOtherTenant]) expect(text, id).not.toContain(id)
    expect(text).toContain('secret file')
    expect(text).not.toContain('[secret file](')
  })

  // A copy may carry only what a public reader can download: the source's list blocks are filled in
  // with page titles, and a title that spells an attachment id is not a reference to it.
  it('copies no file that the public download gate refuses', async () => {
    const host = await page(dbA, A.id, spaceA, 'List host', ':::children\n:::\n', { publish: false })
    // A public page with a file uploaded after its publish: private to readers.
    const secret = randomUUID()
    const listed = await page(dbA, A.id, spaceA, `see wks-attachment:${secret} here`, 'listed body', { parentId: host })
    await setPagePublic(dbA, fgaClient, driver, { pageId: listed, tenantId: A.id, userId: 'dev-user' })
    await attach(A.id, listed, secret)
    await publishPage(dbA, fgaClient, driver, app.storageDriver, { pageId: host, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    await setPagePublic(dbA, fgaClient, driver, { pageId: host, tenantId: A.id, userId: 'dev-user' })
    // The list a visitor sees is stored at publish, and stays empty until the page is public.
    await publishPage(dbA, fgaClient, driver, app.storageDriver, { pageId: host, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    expect(await attachmentVisibleToReader(dbA, fgaClient, { attachmentId: secret, pageId: listed, subject: 'user:anonymous' })).toBe(false)

    const { pageId } = await copyPublicPage(dbB, fgaClient, driver, app.storageDriver, {
      tenantId: B.id, plan: 'business', userId: 'dev-user', spaceId: spaceB, source: srcUrl(host),
    })
    expect(await ydocText(pageId)).toContain(`(/p/${listed})`) // the list itself was copied
    const rows = await admin<{ s3_key: string }[]>`SELECT s3_key FROM attachments WHERE page_id = ${pageId}`
    for (const r of rows) putKeys.push(r.s3_key)
    expect(rows).toEqual([])
  })

  it('rewrites mapped ids and drops the rest to their label (pure)', () => {
    const out = rewriteAttachmentRefs('![a](wks-attachment:x?align=left) [b](wks-attachment:y) <img src="wks-attachment:y">', new Map([['x', 'X2']]))
    expect(out).toBe('![a](wks-attachment:X2?align=left) b <img src="#">')
    expect(sourceNote('en', 'T [1]', 'https://h/pub/p')).toBe('\n\n---\n\nCopied from: [T \\[1\\]](https://h/pub/p)\n')
  })
})

describe('checks the destination and rate limit when copying to my workspace', () => {
  it('a member without edit on the destination space is refused (403) and nothing is created', async () => {
    const before = await pagesInB()
    await expect(copyPublicPage(dbB, fgaClient, driver, app.storageDriver, {
      tenantId: B.id, plan: 'business', userId: 'reader-without-edit-pubgrowth', spaceId: spaceB, source: srcUrl(pubPage),
    })).rejects.toMatchObject({ statusCode: 403 })
    expect(await pagesInB()).toBe(before)
  })

  it('a share-link guest or a signed-out caller cannot reach the endpoint', async () => {
    const r = await app.inject({ method: 'POST', url: '/public-copy', headers: { host: `${B.slug}.localhost`, 'content-type': 'application/json' }, payload: { source: srcUrl(pubPage), spaceId: spaceB } })
    expect(r.statusCode).toBe(401)
  })

  it('the per-account limit answers 429 once spent', async () => {
    await app.valkey.del('rl:pubcopy:dev-user')
    try {
      let last = 0
      for (let i = 0; i <= PUBLIC_COPY_MAX_PER_HOUR; i++) {
        last = (await app.inject({ method: 'POST', url: '/public-copy', headers: B.H, payload: { source: 'not a url', spaceId: spaceB } })).statusCode
        if (i < PUBLIC_COPY_MAX_PER_HOUR) expect(last, `call ${i + 1}`).toBe(404)
      }
      expect(last).toBe(429)
    } finally {
      await app.valkey.del('rl:pubcopy:dev-user')
    }
  })
})
