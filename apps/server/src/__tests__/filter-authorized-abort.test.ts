import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { filterAuthorized } from '@wikistead/authz'

function fakeFga(allow: (id: string) => boolean, onBatch?: () => void) {
  const batchChunks: number[] = []
  const client = {
    batchCheck: async (body: { checks: { object: string; correlationId?: string }[] }) => {
      batchChunks.push(body.checks.length)
      onBatch?.()
      return {
        result: body.checks.map((c) => ({
          allowed: allow(c.object.replace(/^page:/, '')),
          request: c,
          correlationId: c.correlationId!,
        })),
      }
    },
  } as unknown as OpenFgaClient
  return { client, batchChunks }
}

// A per-relation fake, so the view_base/restricted/trashed calls can be counted separately from the
// fallback `view` pass. `allowFor` allows everything by default.
function fakeFgaByRelation(onBatch?: () => void, allowFor: (relation: string) => boolean = () => true) {
  const calls: { relation: string; count: number }[] = []
  const client = {
    batchCheck: async (body: { checks: { relation: string; correlationId?: string }[] }) => {
      const relation = body.checks[0]?.relation ?? ''
      calls.push({ relation, count: body.checks.length })
      onBatch?.()
      return {
        result: body.checks.map((c) => ({ allowed: allowFor(relation), request: c, correlationId: c.correlationId! })),
      }
    },
  } as unknown as OpenFgaClient
  return { client, calls }
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`)

describe('filterAuthorized stops between waves on abort', () => {
  it('an abort after the first wave stops later waves and throws', async () => {
    const abort = new AbortController()
    // 200 ids @ 50/chunk, 1 lane → 4 waves. Abort fires during the first batch, so wave 2 must not start.
    const { client, batchChunks } = fakeFga(() => true, () => abort.abort())
    await expect(
      filterAuthorized(client, 'user:u', 'edit', ids(200), undefined, 'page', 1, abort.signal),
    ).rejects.toThrow(/aborted/)
    expect(batchChunks.length, 'only the in-flight wave ran; the rest never started').toBe(1)
  })

  it('an abort throws instead of returning a partial set', async () => {
    const abort = new AbortController()
    const { client } = fakeFga((id) => id !== 'id-3', () => abort.abort())
    // A partial set would read as "everything else was denied".
    await expect(
      filterAuthorized(client, 'user:u', 'edit', ids(120), undefined, 'page', 1, abort.signal),
    ).rejects.toThrow()
  })

  it('behaves as usual without a signal', async () => {
    const { client, batchChunks } = fakeFga((id) => id !== 'id-7')
    const out = await filterAuthorized(client, 'user:u', 'edit', ids(120), undefined, 'page', 1)
    expect(out.size).toBe(119)
    expect(out.has('id-7')).toBe(false)
    expect(batchChunks.length).toBe(3)
  })

  it('an already-aborted signal stops before any wave', async () => {
    const abort = new AbortController()
    abort.abort()
    const { client, batchChunks } = fakeFga(() => true)
    await expect(
      filterAuthorized(client, 'user:u', 'edit', ids(100), undefined, 'page', 1, abort.signal),
    ).rejects.toThrow(/aborted/)
    expect(batchChunks.length).toBe(0)
  })
})

// The cheap view/page pass runs view_base, restricted and trashed waves before the `view` pass.
describe('the cheap view/page pass also stops between chunks', () => {
  it('an abort during the first view_base chunk stops all later calls', async () => {
    const abort = new AbortController()
    // 100 ids at 50 per chunk is two chunks per relation (6 calls). Abort during the first.
    const { client, calls } = fakeFgaByRelation(() => abort.abort())
    await expect(
      filterAuthorized(client, 'user:u', 'view', ids(100), undefined, 'page', 1, abort.signal),
    ).rejects.toThrow(/aborted/)
    expect(calls.length, 'only the in-flight view_base chunk ran').toBe(1)
    expect(calls[0].relation).toBe('view_base')
  })

  it('an abort between view_base and restricted stops before restricted', async () => {
    const abort = new AbortController()
    // 30 ids is one chunk, so the abort is seen between calls.
    let seen = 0
    const { client, calls } = fakeFgaByRelation(() => { seen++; if (seen === 1) abort.abort() })
    await expect(
      filterAuthorized(client, 'user:u', 'view', ids(30), undefined, 'page', 1, abort.signal),
    ).rejects.toThrow(/aborted/)
    expect(calls.map((c) => c.relation), 'restricted must never be asked once view_base already saw the abort').toEqual(['view_base'])
  })

  it('without a signal, runs view_base, restricted and trashed', async () => {
    // These answers settle every id as allowed, so `view` is never called.
    const { client, calls } = fakeFgaByRelation(undefined, (relation) => relation === 'view_base')
    const out = await filterAuthorized(client, 'user:u', 'view', ids(30), undefined, 'page', 1)
    expect(calls.map((c) => c.relation)).toEqual(['view_base', 'restricted', 'trashed'])
    expect(out.size).toBe(30)
  })
})
