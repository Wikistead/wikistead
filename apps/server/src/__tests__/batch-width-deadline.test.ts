// Retrying narrower batches must never allow an id the store did not allow. Uses 'edit' because 'view'
// on pages takes a separate allow-only path.
import { describe, it, expect, afterEach } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import {
  filterAuthorized, registerAuthzDegradationSink, resetAuthzDegradationSink, type AuthzDegradation,
} from '@wikistead/authz'
import { registerAuthzHooks } from '@wikistead/hooks'

/**
 * A store that errors on every entry of a batch wider than `answersUpTo`, as OpenFGA does when a
 * batch misses its deadline. Narrower batches answer normally.
 */
function deadlineStore(answersUpTo: number, allow: (id: string) => boolean = () => true) {
  const widths: number[] = []
  const asked: string[] = []
  const client = {
    batchCheck: async (body: { checks: { object: string; correlationId?: string }[] }) => {
      widths.push(body.checks.length)
      const tooWide = body.checks.length > answersUpTo
      return {
        result: body.checks.map((c) => {
          const id = c.object.replace(/^[a-z_]+:/, '')
          asked.push(id)
          return tooWide
            ? {
                allowed: false, request: c, correlationId: c.correlationId!,
                error: { internal_error: 'deadline_exceeded', message: 'context deadline exceeded' },
              }
            : { allowed: allow(id), request: c, correlationId: c.correlationId! }
        }),
      }
    },
  } as unknown as OpenFgaClient
  return { client, widths, asked }
}

const ids = (n: number, p = 'p') => Array.from({ length: n }, (_, i) => `${p}${i}`)
const even = (id: string) => Number(id.replace(/^\D+/, '')) % 2 === 0

afterEach(() => {
  resetAuthzDegradationSink()
  registerAuthzHooks({ beforeCheck: undefined, afterCheck: undefined })
})

describe('a batch too wide for the deadline is asked again, narrower', () => {
  it('answers all fifty when the store can only answer ten at a time', async () => {
    const { client, widths } = deadlineStore(10, even)

    const out = await filterAuthorized(client, 'user:u', 'edit', ids(50))

    // A mix of allow and deny, so the result must come from the store.
    expect(out).toEqual(new Set(ids(50).filter(even)))
    expect(out.size).toBe(25)
    // One failed wide batch, then the remainder in narrower batches.
    expect(widths[0], 'first trip stays wide').toBe(50)
    expect(widths.slice(1), 'the remainder is re-asked in narrower trips').toEqual([10, 10, 10, 10, 10])
  })

  it('answers a request at the documented cap of 256 ids', async () => {
    const { client } = deadlineStore(10, even)
    const out = await filterAuthorized(client, 'user:u', 'edit', ids(256))
    expect(out).toEqual(new Set(ids(256).filter(even)))
    expect(out.size).toBe(128)
  })

  it('asks again only for the unanswered ids', async () => {
    // Re-asking a settled id would run the `afterCheck` hook on it twice.
    const seen: string[] = []
    registerAuthzHooks({ afterCheck: async (ctx, allowed) => { seen.push(ctx.resource.id); return allowed } })
    // Errors on the first three ids at any width. The rest answer on the first trip.
    const answered = new Set<string>()
    const widths: number[] = []
    const client = {
      batchCheck: async (body: { checks: { object: string; correlationId?: string }[] }) => {
        widths.push(body.checks.length)
        return {
          result: body.checks.map((c) => {
            const id = c.object.replace(/^[a-z_]+:/, '')
            const broken = Number(id.slice(1)) < 3
            if (!broken) answered.add(id)
            return broken
              ? {
                  allowed: false, request: c, correlationId: c.correlationId!,
                  error: { internal_error: 'deadline_exceeded', message: 'context deadline exceeded' },
                }
              : { allowed: true, request: c, correlationId: c.correlationId! }
          }),
        }
      },
    } as unknown as OpenFgaClient

    const out = await filterAuthorized(client, 'user:u', 'edit', ids(10))

    expect(widths, 'the second trip carries the three silent ids and nothing else').toEqual([10, 3])
    expect(out).toEqual(new Set(ids(10).filter((id) => Number(id.slice(1)) >= 3)))
    // Seven ids got an answer, and each was shown to the hook exactly once.
    expect(seen).toHaveLength(7)
    expect(new Set(seen).size).toBe(7)
  })

  it('reports the ids recovered by the narrower pass', async () => {
    const reports: AuthzDegradation[] = []
    registerAuthzDegradationSink((d) => reports.push(d))
    const { client } = deadlineStore(10, even)

    await filterAuthorized(client, 'user:u', 'edit', ids(50))

    expect(reports, 'one report for the chunk, not one per trip').toHaveLength(1)
    expect(reports[0].recovered, 'fifty missed the deadline, then answered').toBe(50)
    expect(reports[0].unanswered, 'nobody lost a row').toBe(0)
    expect(reports[0].candidates).toBe(50)
    expect(reports[0].firstError).toMatch(/deadline_exceeded/)
  })

  it('asks a healthy store once and reports nothing', async () => {
    const reports: AuthzDegradation[] = []
    registerAuthzDegradationSink((d) => reports.push(d))
    const { client, widths } = deadlineStore(50, even)

    const out = await filterAuthorized(client, 'user:u', 'edit', ids(50))

    expect(widths).toEqual([50])
    expect(reports).toEqual([])
    expect(out).toEqual(new Set(ids(50).filter(even)))
  })

  it('refuses, rather than denies, when the store answers at no width', async () => {
    const { client, widths } = deadlineStore(0)
    await expect(filterAuthorized(client, 'user:u', 'edit', ids(50)))
      .rejects.toThrow(/answered none of 50/)
    expect(widths, 'it did try narrower before refusing').toEqual([50, 10, 10, 10, 10, 10])
  })

  it('denies ids that stay unanswered while answering the rest', async () => {
    // Three ids error at every width: they are denied and the call does not fail.
    const client = {
      batchCheck: async (body: { checks: { object: string; correlationId?: string }[] }) => ({
        result: body.checks.map((c) => {
          const id = c.object.replace(/^[a-z_]+:/, '')
          return Number(id.slice(1)) < 3
            ? {
                allowed: false, request: c, correlationId: c.correlationId!,
                error: { internal_error: 'deadline_exceeded', message: 'context deadline exceeded' },
              }
            : { allowed: true, request: c, correlationId: c.correlationId! }
        }),
      }),
    } as unknown as OpenFgaClient
    const reports: AuthzDegradation[] = []
    registerAuthzDegradationSink((d) => reports.push(d))

    const out = await filterAuthorized(client, 'user:u', 'edit', ids(10))

    expect(out).toEqual(new Set(ids(10).filter((id) => Number(id.slice(1)) >= 3)))
    expect(reports).toHaveLength(1)
    expect(reports[0].unanswered).toBe(3)
    expect(reports[0].recovered).toBe(0)
  })
})
