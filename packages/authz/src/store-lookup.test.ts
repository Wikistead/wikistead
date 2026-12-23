// Read-only store resolution used by collab. A fake client records calls so the tests can assert
// that nothing writes to OpenFGA.
import { describe, it, expect, afterEach } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { resolveFgaReadOnly, STORE_NAME } from './store-lookup.js'
import { fgaModelId, resetResolvedFgaForTests, fgaClient } from './client.js'

// Every SDK method that changes OpenFGA state. Resolution must call none of them.
const WRITE_METHODS = ['createStore', 'deleteStore', 'writeAuthorizationModel', 'write', 'writeTuples', 'deleteTuples', 'writeAssertions']

function fakeFga(opts: { stores: { id: string; name: string }[][]; models?: Record<string, string[]> }) {
  const calls: string[] = []
  const pages = opts.stores
  const handler: ProxyHandler<object> = {
    get(_t, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined
      return async (req?: { continuationToken?: string; storeId?: string }) => {
        calls.push(prop)
        if (prop === 'listStores') {
          const i = req?.continuationToken ? Number(req.continuationToken) : 0
          return { stores: pages[i] ?? [], continuation_token: i + 1 < pages.length ? String(i + 1) : '' }
        }
        if (prop === 'readAuthorizationModels') {
          const ids = opts.models?.[req?.storeId ?? ''] ?? []
          return { authorization_models: ids.map((id) => ({ id })) }
        }
        if (WRITE_METHODS.includes(prop)) return { id: 'created', authorization_model_id: 'written' }
        throw new Error(`unexpected call ${prop}`)
      }
    },
  }
  return { fga: new Proxy({}, handler) as unknown as OpenFgaClient, calls }
}

const marker = (storeId: string, modelId: string) => ({ __fake: `${storeId}/${modelId}` }) as unknown as OpenFgaClient
const quiet = () => {}

afterEach(() => resetResolvedFgaForTests())

describe('resolveFgaReadOnly', () => {
  it('finds the store by name (across pages) and adopts its newest model, binding fgaClient', async () => {
    const { fga, calls } = fakeFga({
      stores: [[{ id: 'other', name: 'not-ours' }], [{ id: 'ours', name: STORE_NAME }]],
      models: { ours: ['m-newest', 'm-older'] },
    })
    const lines: string[] = []
    const out = await resolveFgaReadOnly({}, { fga, makeClient: marker, log: (l) => lines.push(l) })
    expect(out).toEqual({ storeId: 'ours', storeState: 'found', modelId: 'm-newest', modelState: 'found' })
    expect(fgaModelId()).toBe('m-newest')
    expect((fgaClient as unknown as { __fake: string }).__fake).toBe('ours/m-newest')
    expect(lines.join('\n')).toContain('openfga-resolve: store=ours (found), model=m-newest (found)')
    expect(calls.filter((c) => WRITE_METHODS.includes(c))).toEqual([])
  })

  it('uses explicit OPENFGA_STORE_ID and OPENFGA_MODEL_ID without listing', async () => {
    const { fga, calls } = fakeFga({ stores: [[{ id: 'ours', name: STORE_NAME }]], models: { ours: ['m-newest'] } })
    const out = await resolveFgaReadOnly(
      { OPENFGA_STORE_ID: 'pinned', OPENFGA_MODEL_ID: 'm-pinned' },
      { fga, makeClient: marker, log: quiet },
    )
    expect(out).toEqual({ storeId: 'pinned', storeState: 'given', modelId: 'm-pinned', modelState: 'given' })
    expect(fgaModelId()).toBe('m-pinned')
    expect(calls).toEqual([])
  })

  it('reads the newest model of a given store id without listing', async () => {
    const { fga, calls } = fakeFga({ stores: [[{ id: 'ours', name: STORE_NAME }]], models: { pinned: ['m-p'] } })
    const out = await resolveFgaReadOnly({ OPENFGA_STORE_ID: 'pinned' }, { fga, makeClient: marker, log: quiet })
    expect(out).toMatchObject({ storeId: 'pinned', storeState: 'given', modelId: 'm-p', modelState: 'found' })
    expect(calls).toEqual(['readAuthorizationModels'])
  })

  it('refuses when no store has the name and creates nothing', async () => {
    const { fga, calls } = fakeFga({ stores: [[{ id: 'x', name: 'someone-else' }]] })
    await expect(resolveFgaReadOnly({}, { fga, makeClient: marker, log: quiet, who: 'collab' })).rejects.toThrow(
      /FATAL: collab could not resolve its OpenFGA store: no store is named "wikistead"/,
    )
    expect(calls.filter((c) => WRITE_METHODS.includes(c))).toEqual([])
    expect(fgaModelId()).toBeUndefined()
  })

  it('refuses when several stores share the name, naming every id', async () => {
    const { fga, calls } = fakeFga({ stores: [[{ id: 'a', name: STORE_NAME }], [{ id: 'b', name: STORE_NAME }]] })
    await expect(resolveFgaReadOnly({}, { fga, makeClient: marker, log: quiet })).rejects.toThrow(
      /more than one store is named "wikistead": a, b — pin OPENFGA_STORE_ID/,
    )
    expect(calls.filter((c) => WRITE_METHODS.includes(c))).toEqual([])
  })

  it('a store with no model refuses instead of writing one', async () => {
    const { fga, calls } = fakeFga({ stores: [[{ id: 'ours', name: STORE_NAME }]], models: {} })
    await expect(resolveFgaReadOnly({}, { fga, makeClient: marker, log: quiet })).rejects.toThrow(
      /store ours has no authorization model yet/,
    )
    expect(calls).not.toContain('writeAuthorizationModel')
    expect(calls.filter((c) => WRITE_METHODS.includes(c))).toEqual([])
  })
})
