// A restore flushes the live draft first, so words typed just before it do not survive alongside
// the restored version.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { restoreRevision } from '../routes/revisions.js'
import { fakeCollabFlush, mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let sub: string
let spaceId: string
beforeAll(async () => {
  f = await mcpFixture('tmcprest')
  sub = await f.member('Writer')
  spaceId = await f.space(sub)
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

describe('restore flushes the live draft first', () => {
  it('drops text that was only in the live document', async () => {
    const pageId = await f.page(sub, spaceId, 'Page', { published: 'version one' })
    const [rev] = await f.admin<{ id: string }[]>`SELECT id FROM revisions WHERE page_id = ${pageId}`
    // The live document: the saved one plus a sentence the debounce has not written yet.
    const [saved] = await f.admin<{ ydoc: Buffer }[]>`SELECT ydoc FROM pages WHERE id = ${pageId}`
    const live = new Y.Doc()
    Y.applyUpdate(live, new Uint8Array(saved!.ydoc))
    live.getText('content').insert(11, ' and a sentence nobody saved')

    const stop = await fakeCollabFlush(f, async () => {
      await f.admin`UPDATE pages SET ydoc = ${Buffer.from(Y.encodeStateAsUpdate(live))} WHERE id = ${pageId}`
    })
    try {
      await restoreRevision(f.db, f.app.fga, f.valkey, f.app.storageDriver, { tenantId: f.tenant.id, pageId, revId: rev!.id, userId: sub, plan: 'pro' })
    } finally { stop() }

    const [after] = await f.admin<{ ydoc: Buffer }[]>`SELECT ydoc FROM pages WHERE id = ${pageId}`
    Y.applyUpdate(live, new Uint8Array(after!.ydoc)) // what the open editor ends up showing
    expect(live.getText('content').toString()).toBe('version one')
  })
})
