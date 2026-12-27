import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { deleteTuples, isAlreadyConverged, replaceTuples } from './tuples.js'

const T = (user: string) => ({ user, relation: 'parent', object: 'page:child' })
const refusing = {
  write: async () => { throw Object.assign(new Error("cannot write a tuple which already exists: user: 'page:b'"), { statusCode: 400 }) },
} as unknown as OpenFgaClient
const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e)

describe('replaceTuples', () => {
  it('sends the removals and additions in one write, and nothing for no change', async () => {
    const sent: unknown[] = []
    const fga = { write: async (body: unknown) => { sent.push(body) } } as unknown as OpenFgaClient
    await replaceTuples(fga, { deletes: [T('page:a')], writes: [T('page:b')] })
    await replaceTuples(fga, { deletes: [], writes: [] })
    expect(sent).toEqual([{ deletes: [T('page:a')], writes: [T('page:b')] }])
  })

  it('reports a refusal as a failure, with no store wording', async () => {
    const err = await caught(replaceTuples(refusing, { deletes: [T('page:a')], writes: [T('page:b')] }))
    expect(err).toMatchObject({ statusCode: 500, code: 'authz_write_refused' })
    expect((err as Error).message).not.toMatch(/tuple|parent/)
    expect(isAlreadyConverged(err), 'nothing was applied').toBe(false)
    expect(isAlreadyConverged(await caught(deleteTuples(refusing, [T('page:a')]))), 'the single form may be').toBe(true)
  })
})
