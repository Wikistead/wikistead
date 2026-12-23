// Degraded authorization batches: ids the store could not answer are denied and reported to a sink,
// since otherwise they look exactly like pages the user may not see. Reporting never changes the result.
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import type { FastifyInstance } from 'fastify'
import {
  filterAuthorized, registerAuthzDegradationSink, resetAuthzDegradationSink, hasAuthzDegradationSink,
  type AuthzDegradation,
} from '@wikistead/authz'
import { buildApp } from '../app.js'

// A store that errors on some ids, as a saturated OpenFGA does.
function store(errorFor: (id: string) => boolean, allow: (id: string) => boolean = () => true, dropFor: (id: string) => boolean = () => false) {
  return {
    batchCheck: async (body: { checks: { object: string; correlationId?: string }[] }) => ({
      // `dropFor` omits the entry entirely, which carries no error text.
      result: body.checks.flatMap((c) => {
        const id = c.object.replace(/^[a-z_]+:/, '')
        if (dropFor(id)) return []
        return [errorFor(id)
          ? {
              allowed: false, request: c, correlationId: c.correlationId!,
              error: { internal_error: 'deadline_exceeded', message: 'context deadline exceeded' },
            }
          : { allowed: allow(id), request: c, correlationId: c.correlationId! }]
      }),
    }),
  } as unknown as OpenFgaClient
}

const ids = (n: number, p = 'p') => Array.from({ length: n }, (_, i) => `${p}${i}`)

afterEach(() => resetAuthzDegradationSink())

describe('a thinned batch is reported', () => {
  it('reports how many ids went unanswered and the store\'s error', async () => {
    const seen: AuthzDegradation[] = []
    registerAuthzDegradationSink((d) => seen.push(d))

    const out = await filterAuthorized(store((id) => Number(id.slice(1)) < 3), 'user:u', 'view', ids(10))

    expect(seen).toHaveLength(1)
    expect(seen[0].unanswered, 'the count of lost verdicts').toBe(3)
    expect(seen[0].candidates, 'the size of the batch it happened in').toBe(10)
    expect(seen[0].relation).toBe('view')
    expect(seen[0].resourceType).toBe('page')
    expect(seen[0].firstError, 'the store\'s error').toMatch(/deadline_exceeded/)
    // Only the three that errored are denied.
    expect(out).toEqual(new Set(ids(10).filter((id) => Number(id.slice(1)) >= 3)))
  })

  it('counts ids missing from the response, not only those with errors', async () => {
    const seen: AuthzDegradation[] = []
    registerAuthzDegradationSink((d) => seen.push(d))

    const out = await filterAuthorized(
      store(() => false, () => true, (id) => Number(id.slice(1)) < 3), 'user:u', 'view', ids(10))

    expect(seen, 'missing entries are reported').toHaveLength(1)
    expect(seen[0].unanswered, 'the count of lost verdicts').toBe(3)
    expect(seen[0].candidates).toBe(10)
    expect(seen[0].firstError, 'a placeholder error for missing entries')
      .toMatch(/no entry/)
    // Fail closed for the three, answered for the rest.
    expect(out).toEqual(new Set(ids(10).filter((id) => Number(id.slice(1)) >= 3)))
  })

  it('reports nothing for a healthy batch', async () => {
    const seen: AuthzDegradation[] = []
    registerAuthzDegradationSink((d) => seen.push(d))
    await filterAuthorized(store(() => false), 'user:u', 'view', ids(10))
    expect(seen, 'a clean batch reported itself as degraded').toEqual([])
  })

  it('reports once per degraded chunk', async () => {
    // 120 ids in chunks of 50, where only the middle chunk loses anything.
    const seen: AuthzDegradation[] = []
    registerAuthzDegradationSink((d) => seen.push(d))
    await filterAuthorized(store((id) => { const n = Number(id.slice(1)); return n >= 50 && n < 55 }), 'user:u', 'view', ids(120))
    expect(seen).toHaveLength(1)
    expect(seen[0].unanswered).toBe(5)
    expect(seen[0].candidates, 'the chunk size, not the whole call').toBe(50)
  })
})

describe('reporting does not change the result', () => {
  it('returns identical results with and without a sink', async () => {
    const errored = (id: string) => Number(id.slice(1)) % 4 === 0
    const allow = (id: string) => Number(id.slice(1)) % 3 !== 0

    const silent = await filterAuthorized(store(errored, allow), 'user:u', 'view', ids(60))
    registerAuthzDegradationSink(() => { /* watching */ })
    const watched = await filterAuthorized(store(errored, allow), 'user:u', 'view', ids(60))

    expect(watched).toEqual(silent)
    expect(watched.size, 'the fixture produces a mixed answer')
      .toBeGreaterThan(0)
    expect(watched.size).toBeLessThan(60)
  })

  it('ignores a sink that throws', async () => {
    // A broken logger must not turn a degraded read into a failed one.
    registerAuthzDegradationSink(() => { throw new Error('the log sink is on fire') })
    const out = await filterAuthorized(store((id) => id === 'p0'), 'user:u', 'view', ids(5))
    expect(out).toEqual(new Set(['p1', 'p2', 'p3', 'p4']))
  })
})

describe('server wiring', () => {
  let app: FastifyInstance
  beforeAll(async () => { app = await buildApp() }, 120_000)
  afterAll(async () => { await app?.close(); resetAuthzDegradationSink() })

  it('registers a sink when the server boots', () => {
    expect(hasAuthzDegradationSink(), 'no degradation sink registered').toBe(true)
  })
})
