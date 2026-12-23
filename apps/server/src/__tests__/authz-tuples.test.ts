import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { deleteObjectTuples } from '@wikistead/authz'

function fakeFga(readTuples: Array<{ key?: { user?: string; relation?: string; object?: string } }>) {
  const writes: Array<{ deletes?: unknown[] }> = []
  const client = {
    read: async (req: { object: string }) => {
      expect(req.object).toBe('space:s1') // reads scoped to the target object
      return { tuples: readTuples }
    },
    write: async (req: { deletes?: unknown[] }) => { writes.push(req) },
  } as unknown as OpenFgaClient
  return { client, writes }
}

describe('deleteObjectTuples', () => {
  it('deletes every complete tuple on the object, including share links', async () => {
    const { client, writes } = fakeFga([
      { key: { user: 'user:a', relation: 'viewer', object: 'space:s1' } },
      { key: { user: 'share_link:tok', relation: 'viewer', object: 'space:s1' } },
    ])
    await deleteObjectTuples(client, 'space:s1')
    expect(writes).toHaveLength(1)
    expect(writes[0]!.deletes).toEqual([
      { user: 'user:a', relation: 'viewer', object: 'space:s1' },
      { user: 'share_link:tok', relation: 'viewer', object: 'space:s1' },
    ])
  })

  it('skips malformed tuples and deletes only complete ones', async () => {
    const { client, writes } = fakeFga([
      { key: { user: 'user:a', relation: 'viewer', object: 'space:s1' } },
      { key: { user: 'user:b', relation: '', object: 'space:s1' } }, // malformed → skipped
      { key: { relation: 'viewer', object: 'space:s1' } },            // no user → skipped
      {},                                                             // no key → skipped
    ])
    await deleteObjectTuples(client, 'space:s1')
    expect(writes[0]!.deletes).toEqual([{ user: 'user:a', relation: 'viewer', object: 'space:s1' }])
  })

  it('makes no write when the object has no tuples', async () => {
    const { client, writes } = fakeFga([])
    await deleteObjectTuples(client, 'space:s1')
    expect(writes).toHaveLength(0)
  })
})
