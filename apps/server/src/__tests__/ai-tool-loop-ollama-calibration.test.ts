// Calibrates DEFAULT_MAX_TURNS against a real local model. Ollama's speed says nothing about production
// latency, so it is not used for DEFAULT_DEADLINE_MS.
import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { openaiCompatibleProvider } from '../ai/providers.js'
import { assistantToolDefs, makeExecuteTool } from '../ai/tool-loop.js'
import type { AIProviderConfig, AIToolLoopEvent } from '@wikistead/hooks'

const BASE_URL = process.env.AI_E2E_OLLAMA_BASE_URL
const MODEL = process.env.AI_E2E_OLLAMA_MODEL ?? 'qwen3.5:9b'

// Generous limits so the harness never cuts a run short and under-reports the turn count.
const MEASUREMENT_MAX_TURNS = 20
const MEASUREMENT_DEADLINE_MS = 5 * 60_000

interface ScenarioResult {
  name: string
  providerCalls: number
  turns: number | undefined
  stoppedReason: string | undefined
  toolCallSequence: string[]
  toolResultsOk: boolean
}

function baseFga() {
  return {
    check: async () => ({ allowed: true }),
    batchCheck: async ({ checks }: { checks: { correlationId: string }[] }) => ({
      result: checks.map((c) => ({ correlationId: c.correlationId, allowed: true })),
    }),
    write: async () => {},
    read: async () => ({ tuples: [] }),
  }
}

function baseValkey() {
  type AckCb = (channel: string, msg: string) => void
  let lastSub: { cb?: AckCb } | null = null
  return {
    duplicate: () => {
      const sub: { cb?: AckCb; subscribe: () => Promise<void>; on: (e: string, cb: AckCb) => void; disconnect: () => void } = {
        cb: undefined, subscribe: async () => {}, on: (_e, cb) => { sub.cb = cb }, disconnect: () => {},
      }
      lastSub = sub
      return sub
    },
    publish: async (channel: string) => {
      if (!channel.startsWith('wks:mcpedit:')) return 0
      setImmediate(() => lastSub?.cb?.('ack', JSON.stringify({ ok: true })))
      return 1
    },
  }
}

async function runScenario(opts: {
  name: string
  prompt: string
  searchResults: Array<{ id: string; title: string }>
  fixedRow: Record<string, unknown>
}): Promise<ScenarioResult> {
  const app = Fastify()
  ;(app as unknown as { fga: unknown }).fga = baseFga()
  ;(app as unknown as { searchDriver: unknown }).searchDriver = { search: async () => opts.searchResults }
  ;(app as unknown as { valkey: unknown }).valkey = baseValkey()
  ;(app as unknown as { storageDriver: unknown }).storageDriver = { putObject: async () => {} }

  app.get('/probe', async (req) => {
    ;(req as unknown as { tenant: unknown }).tenant = { id: 'tenant_dev', plan: undefined }
    const stubSql = async () => [opts.fixedRow]
    ;(req as unknown as { db: unknown }).db = { sql: stubSql, tx: async (fn: (sql: unknown) => unknown) => fn(stubSql) }
    ;(req as unknown as { user: unknown }).user = { sub: 'u1', groups: [] }

    const config: AIProviderConfig = { provider: 'openai-compatible', apiKey: 'ollama-does-not-check-this', model: MODEL, baseUrl: BASE_URL }
    const provider = openaiCompatibleProvider(config, { fetcher: (url, init) => fetch(url, init) })

    const events: AIToolLoopEvent[] = []
    for await (const ev of provider.runWithTools!({
      prompt: opts.prompt,
      tools: assistantToolDefs(),
      executeTool: makeExecuteTool(req, app),
      maxTurns: MEASUREMENT_MAX_TURNS,
      deadlineMs: MEASUREMENT_DEADLINE_MS,
    })) events.push(ev)

    return { events }
  })
  await app.ready()
  try {
    const res = await app.inject({ method: 'GET', url: '/probe' })
    const body = res.json() as { events: AIToolLoopEvent[] }
    const events = body.events
    const done = events.find((e) => e.type === 'done') as { type: 'done'; turns?: number; stoppedReason?: string } | undefined
    const toolCallSequence = events.filter((e) => e.type === 'tool_call').map((e) => (e as { name: string }).name)
    const toolResults = events.filter((e) => e.type === 'tool_result') as Array<{ isError: boolean }>
    const result: ScenarioResult = {
      name: opts.name,
      providerCalls: events.filter((e) => e.type === 'tool_call').length + (done ? 1 : 0), // approx, logged for reference only
      turns: done?.turns,
      stoppedReason: done?.stoppedReason,
      toolCallSequence,
      toolResultsOk: toolResults.every((r) => r.isError === false),
    }
    console.log(`[calibration] ${opts.name}: turns=${result.turns} stoppedReason=${result.stoppedReason} tools=${JSON.stringify(toolCallSequence)} allToolResultsOk=${result.toolResultsOk}`)
    return result
  } finally {
    await app.close()
  }
}

describe.skipIf(!BASE_URL)('DEFAULT_MAX_TURNS calibration against a real local Ollama', () => {
  it(
    'runs scenario A, search -> get_page -> create_page -> edit_body -> publish_page',
    async () => {
      const result = await runScenario({
        name: 'A: summarize+file (search/get_page/create_page/edit_body/publish_page)',
        prompt: 'Summarize the page "Foo" and file the result as a new page named "Foo Summary" in space "s1".',
        searchResults: [{ id: 'p-foo', title: 'Foo' }],
        fixedRow: {
          id: 'new-page-id', title: 'Foo',
          published_md: '# Foo\n\nFoo is the internal onboarding page for new engineers. It explains how to set up a local dev environment: install Docker, run `pnpm install`, then `pnpm dev`.',
          published_at: new Date(), ydoc: null, is_home: false, published_query_snapshot: null,
        },
      })
      expect(result.stoppedReason).toBeDefined()
      expect(result.toolResultsOk, 'every real broker call the model made should have succeeded').toBe(true)
    },
    180_000,
  )

  it(
    'runs scenario B, search -> get_page -> create_comment',
    async () => {
      const result = await runScenario({
        name: 'B: find+read+comment (search/get_page/create_comment)',
        prompt: 'Find the page about the "Deployment Runbook", read it, and add a comment summarizing it in one sentence.',
        searchResults: [{ id: 'p-deploy', title: 'Deployment Runbook' }],
        fixedRow: {
          id: 'thread-99', title: 'Deployment Runbook',
          published_md: '# Deployment Runbook\n\nTo deploy: merge the release PR, wait for the image build, then update the prod pin PR. Rollback: revert the prod pin PR and re-apply the previous tag.',
          published_at: new Date(), ydoc: null, is_home: false, published_query_snapshot: null,
        },
      })
      expect(result.stoppedReason).toBeDefined()
      expect(result.toolResultsOk, 'every real broker call the model made should have succeeded').toBe(true)
    },
    180_000,
  )

  it(
    'runs scenario C, search -> get_backlinks -> get_page',
    async () => {
      const result = await runScenario({
        name: 'C: find+backlinks+read (search/get_backlinks/get_page)',
        prompt: 'Find the page about "Database Migrations", see what page links to it, read that linking page, and tell me briefly what it covers.',
        searchResults: [{ id: 'p-migrations', title: 'Database Migrations' }],
        fixedRow: {
          id: 'p-linker', title: 'Rollback Procedure',
          published_md: 'See also /p/p-migrations for schema notes. This runbook explains how to roll back a failed migration: stop writers, restore the last snapshot, then replay the WAL up to the failure point.',
          published_at: new Date(), ydoc: null, is_home: false, published_query_snapshot: null,
        },
      })
      expect(result.stoppedReason).toBeDefined()
      expect(result.toolResultsOk, 'every real broker call the model made should have succeeded').toBe(true)
    },
    180_000,
  )
})
