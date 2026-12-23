// The assistant's edit_body tool returns McpEditResult's `before`/`after` unchanged so the UI can
// show a diff. Uses a Valkey stub that replies with a scripted ack.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { ASSISTANT_TOOLS, AssistantToolError } from '../ai/assistant-tools.js'
import type { McpEditResult } from '../collab-mcpedit.js'

let app: FastifyInstance
let ackToSend: McpEditResult = { ok: true, before: '', after: '' }

function fakeAckingValkey() {
  let messageCb: ((channel: string, msg: string) => void) | undefined
  return {
    duplicate: () => ({
      subscribe: async () => {},
      on: (event: string, cb: (channel: string, msg: string) => void) => { if (event === 'message') messageCb = cb },
      disconnect: () => {},
    }),
    publish: async (_channel: string, data: string) => {
      const req = JSON.parse(data) as { reqId: string }
      // mcpEditDraft attaches its ack listener after publish resolves. A macrotask (a microtask is
      // too early) lets that happen first.
      setTimeout(() => messageCb?.(`wks:mcpeditack:${req.reqId}`, JSON.stringify(ackToSend)), 0)
      return 1 // one subscribed pod
    },
  }
}

beforeAll(async () => {
  app = Fastify()
  ;(app as unknown as { fga: unknown }).fga = { check: async () => ({ allowed: true }) }
  ;(app as unknown as { valkey: unknown }).valkey = fakeAckingValkey()
  app.get('/probe', async (req) => {
    ;(req as unknown as { tenant: unknown }).tenant = { id: 'tenant_dev', plan: undefined }
    ;(req as unknown as { db: unknown }).db = { sql: async () => [] }
    ;(req as unknown as { user: unknown }).user = { sub: 'u1', groups: [] }
    const tool = ASSISTANT_TOOLS.find((t) => t.name === 'edit_body')!
    try {
      const result = await tool.run(req, app, { pageId: 'p1', op: 'append', content: 'new paragraph' })
      return { ok: true, result }
    } catch (e) {
      if (e instanceof AssistantToolError) return { ok: false, error: e.message, kind: e.kind }
      throw e
    }
  })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => { ackToSend = { ok: true, before: '# Title\n\nold', after: '# Title\n\nold\n\nnew paragraph' } })

describe('ASSISTANT_TOOLS edit_body', () => {
  it('returns before and after unchanged on success', async () => {
    const res = await app.inject({ method: 'GET', url: '/probe' })
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.result).toEqual({ ok: true, before: '# Title\n\nold', after: '# Title\n\nold\n\nnew paragraph' })
  })

  it('returns the ordinary tool error on failure', async () => {
    ackToSend = { ok: false, error: 'section not found: X' }
    const res = await app.inject({ method: 'GET', url: '/probe' })
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.error).toBe('section not found: X')
  })
})
