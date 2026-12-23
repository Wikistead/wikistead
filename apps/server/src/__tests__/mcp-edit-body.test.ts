import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkNotation, MCP_SYNTAX_MANIFEST } from '@wikistead/macro-render'
import { fakeCollabEdits, mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let pod: Awaited<ReturnType<typeof fakeCollabEdits>>
let owner: string
let space: string
const draft = async (pageId: string) => (await f.tool(owner, 'get_page', { pageId, version: 'draft' })).text.replace(/^# .*\n\n/, '')

beforeAll(async () => {
  f = await mcpFixture('tmcpedit')
  pod = await fakeCollabEdits(f)
  owner = await f.member('Owner')
  space = await f.space(owner, 'S')
}, 60_000)
afterAll(async () => { pod?.stop(); await f?.close() }, 60_000)

describe('edit_body', () => {
  it('inserts around a heading', async () => {
    const pageId = await f.page(owner, space, 'P', { draft: '## A\n\na\n\n## B\n\nb' })
    expect((await f.tool(owner, 'edit_body', { pageId, op: 'insert_after', heading: 'A', content: 'after A' })).text).toBe(`inserted after section "A" in the draft of page ${pageId}`)
    expect((await f.tool(owner, 'edit_body', { pageId, op: 'insert_before', heading: 'A', content: 'before A' })).text).toBe(`inserted before "A" in the draft of page ${pageId}`)
    expect(await draft(pageId)).toBe('before A\n\n## A\n\na\n\nafter A\n\n## B\n\nb')
  })

  it('sets the tags the index then reads after a publish, and leaves the other keys alone', async () => {
    const pageId = await f.page(owner, space, 'Tagged', { draft: '---\nowner:  ops\ntags: [old]\n---\nbody' })
    expect((await f.tool(owner, 'edit_body', { pageId, op: 'set_tags', tags: [' Runbook ', 'runbook', 'on call'] })).text)
      .toBe(`set the tags of page ${pageId} in its draft: runbook, on call`)
    expect(await draft(pageId)).toBe('---\nowner:  ops\ntags: [runbook, on call]\n---\nbody')
    expect((await f.tool(owner, 'edit_body', { pageId, op: 'set_tags', tags: ['a,b'] })).text).toBe('error: "a,b" cannot be a tag')
    expect((await f.tool(owner, 'edit_body', { pageId, op: 'set_tags' })).text).toBe('error: tags is required for set_tags')
  })

  it('has no way to replace the whole body', async () => {
    const pageId = await f.page(owner, space, 'Whole', { draft: 'keep' })
    for (const op of ['restore_draft', 'replace_all']) {
      expect((await f.tool(owner, 'edit_body', { pageId, op, content: 'x' })).text).toMatch(/^error: op must be /)
    }
    expect((await f.tool(owner, 'edit_body', { pageId, op: 'insert_after', heading: 'A' })).text).toBe('error: content is required for insert_after')
    expect(await draft(pageId)).toBe('keep')
  })

  it('writes anyway, warns about what the edit brought in and lists it all in diff_page', async () => {
    const pageId = await f.page(owner, space, 'Warned', { published: 'x', draft: ':::old\nx\n:::\n' })
    const r = await f.tool(owner, 'edit_body', { pageId, op: 'append', content: ':::callout\nx\n:::' })
    expect(r).toMatchObject({ isError: false, text: `appended to the draft of page ${pageId}\nnotation warnings (see get_syntax_reference):\n- line 5: ":::callout" is not a known block` })
    expect(await draft(pageId)).toContain(':::callout')
    const { text } = await f.tool(owner, 'diff_page', { pageId })
    expect(text).toMatch(/\nnotation warnings \(see get_syntax_reference\):\n- line 1: ":::old" .*\n- line 5: ":::callout"/)
    expect((await f.tool(owner, 'diff_page', { pageId, from: 'published', to: 'published' })).text).toBe('no differences')
  })

  it('warns from create_page too, and lists at most twenty', async () => {
    const { text } = await f.tool(owner, 'create_page', { spaceId: space, title: 'Many', content: ':::nope\n:::\n'.repeat(25) })
    expect(text.split('\n').filter((l) => l.startsWith('- line'))).toHaveLength(20)
    expect(text).toMatch(/\n- and 5 more$/)
  })
})

describe('checkNotation', () => {
  it('is silent about every documented block and about code', () => {
    for (const name of MCP_SYNTAX_MANIFEST.flatMap((e) => e.names)) expect(checkNotation(`:::${name}\nx\n:::\n`), name).toEqual([])
    expect(checkNotation('::::columns\n:::column\na\n:::\n::::\n:::children\n:::\n')).toEqual([])
    expect(checkNotation('```\n:::nope\n```\n\n    :::nope\n\n```unknown-language\n```\n')).toEqual([])
  })
  it('names the line and the block', () => {
    expect(checkNotation('a\n\n:::note\nx\n')).toEqual([{ line: 3, message: '":::note" is never closed with ":::"' }])
    expect(checkNotation(':::embed-page\n\n:::')).toEqual([{ line: 1, message: '":::embed-page" needs a body' }])
    expect(checkNotation(':::roadmap\nx\n:::', ['roadmap'])).toEqual([])
  })
})
