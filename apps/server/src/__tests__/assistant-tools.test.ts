import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { ASSISTANT_TOOLS, AssistantToolError } from '../ai/assistant-tools.js'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'

let app: FastifyInstance
let fgaAllow = true
let valkeyReceived = 0

beforeAll(async () => {
  app = Fastify()
  ;(app as unknown as { fga: unknown }).fga = {
    check: async () => ({ allowed: fgaAllow }),
    batchCheck: async ({ checks }: { checks: { correlationId: string }[] }) => ({
      result: checks.map((c) => ({ correlationId: c.correlationId, allowed: fgaAllow })),
    }),
  }
  ;(app as unknown as { searchDriver: unknown }).searchDriver = { search: async () => (fgaAllow ? [{ id: 'p1', title: 'Match' }] : []) }
  ;(app as unknown as { valkey: unknown }).valkey = {
    duplicate: () => ({ subscribe: async () => {}, on: () => {}, disconnect: () => {} }),
    publish: async () => valkeyReceived,
  }
  // Set req.user/tenant/db as the member-auth hook would.
  app.get('/probe', async (req) => {
    ;(req as unknown as { tenant: unknown }).tenant = { id: 'tenant_dev', plan: undefined }
    ;(req as unknown as { db: unknown }).db = { sql: async () => [{ title: 'Hello', published_md: '# body', published_at: new Date(), ydoc: null }] }
    ;(req as unknown as { user: unknown }).user = { sub: 'u1', groups: [] }
    const name = (req.query as { tool: string }).tool
    const tool = ASSISTANT_TOOLS.find((t) => t.name === name)!
    const argsJson = (req.query as { args?: string }).args
    try {
      const result = await tool.run(req, app, argsJson ? JSON.parse(argsJson) : {})
      return { ok: true, result }
    } catch (e) {
      if (e instanceof AssistantToolError) return { ok: false, error: e.message, kind: e.kind }
      throw e
    }
  })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => { fgaAllow = true; valkeyReceived = 0; resetEntitlementsResolver() })

const call = (tool: string, args?: object) => app.inject({ method: 'GET', url: `/probe?tool=${tool}${args ? `&args=${encodeURIComponent(JSON.stringify(args))}` : ''}` })

describe('ASSISTANT_TOOLS structured results', () => {
  it('get_page returns the structured object from getPublished', async () => {
    const res = await call('get_page', { pageId: 'p1' })
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.result).toMatchObject({ title: 'Hello', publishedMd: '# body' })
    expect(typeof body.result).toBe('object')
  })

  it('search returns {results, nextCursor}', async () => {
    const res = await call('search', { query: 'match' })
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.result.results).toEqual([{ id: 'p1', title: 'Match' }])
    expect(body.result).toHaveProperty('nextCursor')
  })
})

describe('ASSISTANT_TOOLS not-found responses match the MCP tools', () => {
  it('get_page without view returns "page not found", not "forbidden"', async () => {
    fgaAllow = false
    const res = await call('get_page', { pageId: 'secret' })
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.error).toBe('page not found')
    expect(body.error).not.toContain('forbidden')
  })

  it('edit_body for a non-editor returns "cannot edit that page"', async () => {
    fgaAllow = false
    const res = await call('edit_body', { pageId: 'p1', op: 'append', content: 'x' })
    expect(res.json()).toEqual({ ok: false, error: 'cannot edit that page', kind: 'authz_denied' })
  })

  it('list_pages without space view returns "space not found"', async () => {
    fgaAllow = false
    const res = await call('list_pages', { spaceId: 'secret' })
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.error).toBe('space not found')
  })
})

describe('ASSISTANT_TOOLS validation errors match the MCP wording', () => {
  it('required-arg validation, per tool', async () => {
    expect((await call('get_page', {})).json().error).toBe('pageId is required')
    expect((await call('list_pages', {})).json().error).toBe('spaceId is required')
    expect((await call('get_backlinks', {})).json().error).toBe('pageId is required')
    expect((await call('search', {})).json().error).toBe('query is required')
    expect((await call('create_page', {})).json().error).toBe('spaceId is required')
    expect((await call('publish_page', {})).json().error).toBe('pageId is required')
    expect((await call('create_comment', {})).json().error).toBe('pageId is required')
  })

  it('edit_body validates op, content and heading', async () => {
    expect((await call('edit_body', { pageId: 'p1' })).json().error).toBe("op must be 'append' or 'replace_section'")
    expect((await call('edit_body', { pageId: 'p1', op: 'append' })).json().error).toBe('content is required')
    expect((await call('edit_body', { pageId: 'p1', op: 'replace_section', content: 'x' })).json().error).toBe('heading is required for replace_section')
  })

  // The collab layer accepts `restore_draft` for undo only. Nothing validates args against inputSchema,
  // so the tool's runtime check is what refuses it.
  it('refuses op "restore_draft"', async () => {
    expect((await call('edit_body', { pageId: 'p1', op: 'restore_draft', content: 'x' })).json().error).toBe(
      "op must be 'append' or 'replace_section'",
    )
  })
})

// `mcpWrite` gates only the MCP dispatcher. The built-in assistant calls the brokers directly.
describe('ASSISTANT_TOOLS write tools are not gated on mcpWrite', () => {
  it('edit_body is not refused by entitlement when mcpWrite is false', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, mcpWrite: false }))
    fgaAllow = true
    valkeyReceived = 0
    const res = await call('edit_body', { pageId: 'p1', op: 'append', content: 'hello' })
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.error).toContain('retry') // no collab server here, so CollabUnavailableError
    expect(body.error).not.toContain('plan')
  })
})

// The tool loop aborts on 'authz_denied' (write-tool authz refusals) and returns every other
// error ('other', the default) to the model as a recoverable result.
describe('AssistantToolError.kind', () => {
  it('write-tool authz refusals are kind "authz_denied"', async () => {
    fgaAllow = false
    for (const [tool, args] of [
      ['create_page', { spaceId: 's1' }],
      ['publish_page', { pageId: 'p1' }],
      ['edit_body', { pageId: 'p1', op: 'append', content: 'x' }],
      ['create_comment', { pageId: 'p1', body: 'hi' }],
    ] as const) {
      const body = (await call(tool, args)).json()
      expect(body.ok, `${tool} should have failed`).toBe(false)
      expect(body.kind, `${tool} authz refusal kind`).toBe('authz_denied')
    }
  })

  it('a read tool\'s not-found is kind "other"', async () => {
    fgaAllow = false
    const body = (await call('get_page', { pageId: 'secret' })).json()
    expect(body.error).toBe('page not found')
    expect(body.kind).toBe('other')
  })

  it('validation errors are kind "other"', async () => {
    const body = (await call('get_page', {})).json()
    expect(body.error).toBe('pageId is required')
    expect(body.kind).toBe('other')
  })
})
