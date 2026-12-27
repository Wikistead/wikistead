import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let owner: string
let reader: string
let open: string
let closed: string

beforeAll(async () => {
  f = await mcpFixture('tmcpfile')
  owner = await f.member('Owner')
  reader = await f.member('Reader')
  open = await f.space(owner, 'Open')
  closed = await f.space(owner, 'Closed')
  await f.grant([{ user: `user:${reader}`, relation: 'viewer_member', object: `space:${open}` }])
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

async function upload(pageId: string, filename: string, contentType: string, body: string) {
  const { text } = await f.tool(owner, 'create_upload', { pageId, filename, contentType, size: body.length })
  const [, id, url] = /^attachment (\S+)\nPUT (\S+)\nContent-Type: /.exec(text)!
  const put = await fetch(url!, { method: 'PUT', headers: { 'content-type': contentType }, body })
  expect(put.ok).toBe(true)
  return { id: id!, confirmed: await f.tool(owner, 'confirm_upload', { attachmentId: id! }) }
}

describe('files over MCP', () => {
  it('uploads, returns the Markdown to insert, lists, and gives the bytes back', async () => {
    const pageId = await f.page(owner, open, 'P', { published: 'x' })
    const doc = await upload(pageId, 'my [notes].txt', 'text/plain', 'hello')
    expect(doc.confirmed.text).toBe(`attached my [notes].txt (5 bytes). Markdown:\n[my notes .txt](wks-attachment:${doc.id})`)
    const pic = await upload(pageId, 'a.png', 'image/png', '\x89PNG')
    expect(pic.confirmed.text).toContain(`\n![a.png](wks-attachment:${pic.id})`)
    // Until a publish uses them, the files are as private as the draft.
    expect((await f.tool(reader, 'get_attachments', { pageId })).text).toBe('no files')
    expect((await f.tool(reader, 'get_attachments', { pageId, attachmentId: doc.id })).text).toBe('error: attachment not found')
    await f.setDraft(pageId, `x\n\n[my notes .txt](wks-attachment:${doc.id})\n\n![a.png](wks-attachment:${pic.id})\n`)
    expect((await f.tool(owner, 'publish_page', { pageId })).text).not.toMatch(/^error/)
    expect((await f.tool(reader, 'get_attachments', { pageId })).text).toContain(`- my [notes].txt (${doc.id}) · text/plain · 5 bytes`)
    const link = (await f.tool(reader, 'get_attachments', { pageId, attachmentId: doc.id })).text.split('\n')[1]!
    expect(await (await fetch(link)).text()).toBe('hello')
  })

  it('a file of a hidden page gives no link, although a visible page mentions it', async () => {
    const secret = await f.page(owner, closed, 'Secret', { published: 'x' })
    const { id } = await upload(secret, 's.txt', 'text/plain', 'secret')
    const visible = await f.page(owner, open, 'Mentions', { published: `[s](wks-attachment:${id})` })
    const r = await f.tool(reader, 'get_attachments', { pageId: visible, attachmentId: id })
    expect(r).toEqual(await f.tool(reader, 'get_attachments', { pageId: visible, attachmentId: 'never' }))
    expect(r.text).toBe('error: attachment not found')
  })

  it('a reader cannot add files, and nothing is confirmed before the bytes arrived', async () => {
    const pageId = await f.page(owner, open, 'Q', { published: 'x' })
    expect((await f.tool(reader, 'create_upload', { pageId, filename: 'a', contentType: 'text/plain', size: 1 })).text).toBe('error: cannot add files to that page')
    const { text } = await f.tool(owner, 'create_upload', { pageId, filename: 'a', contentType: 'text/plain', size: 1 })
    const attachmentId = /^attachment (\S+)/.exec(text)![1]!
    expect((await f.tool(reader, 'confirm_upload', { attachmentId })).text).toBe('error: attachment not found')
    expect((await f.tool(owner, 'confirm_upload', { attachmentId })).text).toBe('error: upload not found in storage; upload to the presigned URL first')
    expect((await f.tool(owner, 'get_attachments', { pageId })).text).toBe('no files')
  })
})

describe('the storage quota', () => {
  it('refuses a file that would go over it before any byte is sent', async () => {
    const pageId = await f.page(owner, await f.space(owner, 'Quota'), 'P', { published: 'x' })
    const [{ used }] = await f.admin<[{ used: string }]>`
      SELECT COALESCE(SUM(size_bytes), 0)::text AS used FROM attachments WHERE tenant_id = ${f.tenant.id} AND status = 'confirmed'`
    registerEntitlementsResolver(() => ({ ...UNLIMITED, maxStorageBytes: Number(used) + 10 }))
    try {
      const ask = (size: number) => f.tool(owner, 'create_upload', { pageId, filename: 'f', contentType: 'text/plain', size })
      expect((await ask(10)).isError).toBe(false)
      expect((await ask(11)).text).toBe('error: storage quota exceeded')
    } finally { resetEntitlementsResolver() }
  })
})
