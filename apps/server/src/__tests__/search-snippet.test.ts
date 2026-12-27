import { describe, expect, it } from 'vitest'
import { LogicalSearchDriver } from '../search/driver.js'

// What the driver puts in a hit's snippet, with the index itself stubbed. The stub answers with the raw
// source both ways (whole body and Meilisearch's own crop), as a real index would.
async function snippetFor(body: string, q: string): Promise<string> {
  const driver = new LogicalSearchDriver()
  ;(driver as unknown as { client: unknown }).client = {
    index: () => ({
      search: async () => ({ hits: [{ id: 'p', tenantId: 't', spaceId: 's', title: 'T', body, _formatted: { body } }] }),
    }),
  }
  const [hit] = await driver.search({ tenantId: 't', userId: 'u', groups: [], q })
  return (JSON.parse(JSON.stringify(hit)) as { snippet: string }).snippet
}

describe('search snippet', () => {
  it('shows the words of the page, not its source', async () => {
    const body = '---\ntags: [x]\n---\n# Hello body\n\n:::note\nSome **bold** and a [link](https://example.com).\n:::\n\n![photo.png](wks-attachment:123e4567)\n\n[@Bob Builder](/members/123e4567-e89b-12d3-a456-426614174000)'
    expect(await snippetFor(body, 'bold')).toBe('Hello body Some bold and a link. @Bob Builder')
  })

  it('leaves out what the page does not show', async () => {
    const body = 'Visible <!-- hidden-inline --> text\n\n<!--\nhidden-block\n-->\n\n:::note\n<!-- hidden-nested -->\nkept\n:::\n\n:::table\n<table><tbody><tr><!-- hidden-cell --><td>a &amp; b</td></tr></tbody></table>\n:::\n\n```mermaid\ngraph hidden-diagram\n```\n\n```ts\nconst shown = "<!-- in code -->"\n```'
    expect(await snippetFor(body, 'hidden')).toBe('Visible text kept a & b const shown = "<!-- in code -->"')
  })

  it('cuts around the match', async () => {
    const snippet = await snippetFor(`${'filler '.repeat(100)}needle ${'tail '.repeat(100)}`, 'NEEDLE')
    expect(snippet).toContain('needle')
    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
    expect(snippet.length).toBeLessThanOrEqual(162)
  })

  it('cuts Japanese text around the match', async () => {
    const snippet = await snippetFor(`## 見出し\n\n${'あ'.repeat(300)}検索結果${'い'.repeat(300)}`, '検索結果')
    expect(snippet).toContain('検索結果')
    expect(snippet).not.toContain('##')
  })
})
