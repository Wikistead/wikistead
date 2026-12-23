import { describe, it, expect, afterEach } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { filterAuthorized } from '@wikistead/authz'
import { registerAuthzHooks } from '@wikistead/hooks'

// Fake FGA that records batch sizes and per-id check calls.
function fakeFga(allow: (id: string) => boolean, opts: { errorFor?: (id: string) => boolean; throwBatch?: boolean; dropFor?: (id: string) => boolean } = {}) {
  const batchChunks: number[] = []
  const checkCalls: string[] = []
  const client = {
    check: async ({ object }: { object: string }) => {
      checkCalls.push(object)
      return { allowed: allow(object.replace(/^page:/, '')) }
    },
    batchCheck: async (body: { checks: { user: string; relation: string; object: string; correlationId?: string }[] }) => {
      if (opts.throwBatch) throw new Error('rpc transport error')
      batchChunks.push(body.checks.length)
      return {
        // `dropFor` omits the entry, which differs from an entry carrying an error.
        result: body.checks.flatMap((c) => {
          const id = c.object.replace(/^page:/, '')
          if (opts.dropFor?.(id)) return []
          return [opts.errorFor?.(id)
            ? { allowed: false, request: c, correlationId: c.correlationId!, error: { message: 'item deadline' } }
            : { allowed: allow(id), request: c, correlationId: c.correlationId! }]
        }),
      }
    },
  } as unknown as OpenFgaClient
  return { client, batchChunks, checkCalls }
}

afterEach(() => registerAuthzHooks({ beforeCheck: undefined, afterCheck: undefined }))

describe('filterAuthorized over server-side BatchCheck', () => {
  it('matches a per-check pass and uses batchCheck', async () => {
    const ids = Array.from({ length: 137 }, (_, i) => `p${i}`)
    const allow = (id: string) => Number(id.slice(1)) % 3 !== 0
    const { client, batchChunks, checkCalls } = fakeFga(allow)

    const out = await filterAuthorized(client, 'user:u', 'view', ids)

    const expected = new Set(ids.filter(allow))
    expect(out).toEqual(expected)
    expect(batchChunks.length).toBeGreaterThan(0)
    expect(checkCalls).toHaveLength(0)
  })

  it('160 ids are split into batches of 50 and every id gets a verdict', async () => {
    const ids = Array.from({ length: 160 }, (_, i) => `q${i}`)
    const allow = (id: string) => Number(id.slice(1)) % 2 === 0
    const { client, batchChunks } = fakeFga(allow)

    // 'edit' because 'view' on pages adds a cheap pass with extra checks.
    const out = await filterAuthorized(client, 'user:u', 'edit', ids)

    expect(batchChunks).toEqual([50, 50, 50, 10])
    expect(batchChunks.reduce((a, b) => a + b, 0)).toBe(160)
    const allowed = out.size
    const denied = ids.filter((id) => !out.has(id)).length
    expect(allowed + denied).toBe(160)
    expect(out).toEqual(new Set(ids.filter(allow)))
  })

  it('an item error denies only that id', async () => {
    const ids = ['a', 'b', 'c', 'd']
    const { client } = fakeFga(() => true, { errorFor: (id) => id === 'b' })
    const out = await filterAuthorized(client, 'user:u', 'view', ids)
    expect(out).toEqual(new Set(['a', 'c', 'd']))
  })

  it('a transport error throws', async () => {
    const { client } = fakeFga(() => true, { throwBatch: true })
    await expect(filterAuthorized(client, 'user:u', 'view', ['a', 'b'])).rejects.toThrow(/transport/)
  })

  // If every item errors (e.g. an overloaded store), denying all would return an empty 200 although
  // the rows exist, so this must throw.
  it('every item erroring is a failure, not denials', async () => {
    const { client } = fakeFga(() => true, { errorFor: () => true })
    await expect(filterAuthorized(client, 'user:u', 'view', ['a', 'b', 'c']))
      .rejects.toThrow(/answered none of 3/)
  })

  it('one fully errored chunk fails the whole call', async () => {
    // Returning the second chunk alone would be a truncated list that looks complete.
    const ids = Array.from({ length: 60 }, (_, i) => `r${i}`)
    const { client } = fakeFga(() => true, { errorFor: (id) => Number(id.slice(1)) < 50 })
    await expect(filterAuthorized(client, 'user:u', 'view', ids)).rejects.toThrow(/answered none of 50/)
  })

  // A response with no entry for an id counts as unanswered, like an errored one.
  it('a response with no entries is a failure', async () => {
    const { client } = fakeFga(() => true, { dropFor: () => true })
    await expect(filterAuthorized(client, 'user:u', 'view', ['a', 'b', 'c']))
      .rejects.toThrow(/answered none of 3/)
  })

  it('a partly missing response denies only the missing ids', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `t${i}`)
    const { client } = fakeFga(() => true, { dropFor: (id) => Number(id.slice(1)) % 2 === 0 })
    const out = await filterAuthorized(client, 'user:u', 'view', ids)
    expect(out).toEqual(new Set(ids.filter((id) => Number(id.slice(1)) % 2 === 1)))
  })

  it('a partly errored chunk still answers for the other ids', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `s${i}`)
    const { client } = fakeFga(() => true, { errorFor: (id) => Number(id.slice(1)) % 2 === 0 })
    const out = await filterAuthorized(client, 'user:u', 'view', ids)
    expect(out).toEqual(new Set(ids.filter((id) => Number(id.slice(1)) % 2 === 1)))
  })

  it('beforeCheck short-circuits an id before the batch', async () => {
    const seenByBatch: string[] = []
    const { client } = (() => {
      const c = {
        check: async () => ({ allowed: true }),
        batchCheck: async (body: { checks: { object: string; correlationId?: string; relation: string; user: string }[] }) => {
          for (const chk of body.checks) seenByBatch.push(chk.object.replace(/^page:/, ''))
          return { result: body.checks.map((k) => ({ allowed: true, request: k, correlationId: k.correlationId! })) }
        },
      } as unknown as OpenFgaClient
      return { client: c }
    })()
    // 'edit' to skip the view cheap pass. This fake ignores relations.
    registerAuthzHooks({ beforeCheck: async (ctx) => (ctx.resource.id === 'x' ? false : undefined) })
    const out = await filterAuthorized(client, 'user:u', 'edit', ['x', 'y', 'z'])
    expect(out).toEqual(new Set(['y', 'z']))
    expect(seenByBatch).toEqual(['y', 'z'])
  })

  it('afterCheck overrides the batch verdict per id', async () => {
    const { client } = fakeFga(() => true)
    registerAuthzHooks({ afterCheck: async (ctx, fga) => (ctx.resource.id === 'no' ? false : fga) })
    const out = await filterAuthorized(client, 'user:u', 'view', ['yes1', 'no', 'yes2'])
    expect(out).toEqual(new Set(['yes1', 'yes2']))
  })

  // listSpaces passes the 'space' type, which selects both the relation mapping and object prefix.
  it('the space type maps relation and object and the default is page', async () => {
    const objects: string[] = []
    const relations = new Set<string>()
    const client = {
      check: async () => { throw new Error('per-id check must not run on the batch path') },
      batchCheck: async (body: { checks: { object: string; relation: string; correlationId?: string }[] }) => {
        for (const c of body.checks) { objects.push(c.object); relations.add(c.relation) }
        return { result: body.checks.map((c) => ({ allowed: c.object === 'space:s1', request: c, correlationId: c.correlationId! })) }
      },
    } as unknown as OpenFgaClient

    const out = await filterAuthorized(client, 'user:u', 'manage', ['s1', 's2'], undefined, 'space')
    expect(objects).toEqual(['space:s1', 'space:s2'])
    expect([...relations]).toEqual(['manager'])
    expect(out).toEqual(new Set(['s1']))

    objects.length = 0; relations.clear()
    await filterAuthorized(client, 'user:u', 'manage', ['p1'])
    expect(objects).toEqual(['page:p1'])
    expect([...relations]).toEqual(['manage'])
  })
})
