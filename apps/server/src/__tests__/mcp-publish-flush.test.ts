// The persisted draft lags the live document by the collab debounce, so publish paths flush first.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ASSISTANT_TOOLS } from '../ai/assistant-tools.js'
import { fakeCollabFlush, mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let sub: string
let spaceId: string
beforeAll(async () => {
  f = await mcpFixture('tmcppub')
  sub = await f.member('Writer')
  spaceId = await f.space(sub)
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

const published = async (id: string) => (await f.admin<{ published_md: string | null }[]>`SELECT published_md FROM pages WHERE id = ${id}`)[0]!.published_md

describe('publish flushes the live draft first', () => {
  it('the MCP publish_page tool and the HTTP route publish the text that was still only live', async () => {
    const viaTool = await f.page(sub, spaceId, 'Tool', { draft: 'old' })
    const viaHttp = await f.page(sub, spaceId, 'Http', { draft: 'old' })
    const stop = await fakeCollabFlush(f, (pageId) => f.setDraft(pageId, 'old\n\ntyped just now'))
    try {
      const answer = await f.tool(sub, 'publish_page', { pageId: viaTool })
      expect(answer.isError, answer.text).toBe(false)
      expect(await f.http(sub, 'POST', `/pages/${viaHttp}/publish`)).toMatchObject({ status: 200 })
    } finally { stop() }
    expect(await published(viaTool)).toBe('old\n\ntyped just now')
    expect(await published(viaHttp)).toBe('old\n\ntyped just now')
  })

  it('the built-in assistant publishes through the same operation', async () => {
    const id = await f.page(sub, spaceId, 'Assistant', { draft: 'old' })
    const stop = await fakeCollabFlush(f, (pageId) => f.setDraft(pageId, 'fresh'))
    try {
      const req = { db: f.db, tenant: { id: f.tenant.id, plan: 'pro' }, user: { sub, groups: [] } }
      await ASSISTANT_TOOLS.find((t) => t.name === 'publish_page')!.run(req as never, f.app, { pageId: id })
    } finally { stop() }
    expect(await published(id)).toBe('fresh')
  })

  it('a content-filter refusal is a tool error and reaches the review queue', async () => {
    const id = await f.page(sub, spaceId, 'Filtered', { draft: 'has forbiddenword in it' })
    await f.admin`INSERT INTO tenant_settings (tenant_id, abuse_banned_words) VALUES (${f.tenant.id}, ${['forbiddenword']})
                  ON CONFLICT (tenant_id) DO UPDATE SET abuse_banned_words = EXCLUDED.abuse_banned_words`
    try {
      const answer = await f.tool(sub, 'publish_page', { pageId: id })
      expect(answer).toMatchObject({ isError: true, text: 'error: the workspace content rules refused this publish' })
      const [row] = await f.admin<{ n: number }[]>`SELECT count(*)::int AS n FROM feed_events WHERE page_id = ${id} AND event_type = 'abuse.publish_rejected_banned'`
      expect(row!.n).toBe(1)
    } finally {
      await f.admin`DELETE FROM tenant_settings WHERE tenant_id = ${f.tenant.id}`
    }
  })

})
