import { describe, it, expect, afterEach, afterAll } from 'vitest'
import { FgaApiNotFoundError, type OpenFgaClient } from '@openfga/sdk'
import { dslToModel } from '@wikistead/authz'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import {
  listAllStores,
  searchByName,
  storeExists,
  readWitness,
  writeWitness,
  rebindWitness,
  forgetWitness,
  resolveStoreBinding,
  resolveStoreBindingLocked,
  reconcileModel,
  STORE_NAME,
  type FgaStoreSummary,
} from '../openfga-resolve.js'

const DSL_A = 'model\n  schema 1.1\n\ntype user\n\ntype doc\n  relations\n    define viewer: [user]\n'
const DSL_B = 'model\n  schema 1.1\n\ntype user\n\ntype doc\n  relations\n    define viewer: [user]\n    define editor: [user]\n'

// Recreating the table needs the admin role.
const admin = postgres(process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL!)
afterAll(async () => { await admin.end() })

afterEach(async () => {
  await pool`DELETE FROM openfga_store_binding`.catch(() => {})
})

describe('searchByName', () => {
  const stores: FgaStoreSummary[] = [
    { id: 'a', name: STORE_NAME },
    { id: 'b', name: 'something-else' },
  ]

  it('exactly one match → found', () => {
    expect(searchByName(stores, STORE_NAME)).toEqual({ kind: 'found', storeId: 'a' })
  })

  it('no match → none', () => {
    expect(searchByName(stores, 'nothing-named-this')).toEqual({ kind: 'none' })
  })

  it('more than one match → ambiguous, naming every id', () => {
    const twoNamedTheSame: FgaStoreSummary[] = [...stores, { id: 'c', name: STORE_NAME }]
    const out = searchByName(twoNamedTheSame, STORE_NAME)
    expect(out.kind).toBe('ambiguous')
    expect((out as { ids: string[] }).ids.sort()).toEqual(['a', 'c'])
  })
})

// A minimal fake client that returns everything in one page.
function fakeFga(opts: { stores: FgaStoreSummary[]; live: Set<string> }): OpenFgaClient {
  return {
    listStores: async () => ({ stores: opts.stores, continuation_token: '' }),
    getStore: async ({ storeId }: { storeId: string }) => {
      if (!opts.live.has(storeId)) throw new FgaApiNotFoundError({} as never)
      return { id: storeId, name: STORE_NAME, created_at: '', updated_at: '' }
    },
  } as unknown as OpenFgaClient
}

describe('listAllStores drains every page', () => {
  // Reading only the first page would miss the store and create a second one.
  it('a store that only appears on page two is not missed', async () => {
    let calls = 0
    const paged = {
      listStores: async () => {
        calls++
        if (calls === 1) {
          return { stores: [{ id: 'a', name: 'something-else' }], continuation_token: 'page-2' }
        }
        return { stores: [{ id: 'store-on-page-2', name: STORE_NAME }], continuation_token: '' }
      },
    } as unknown as OpenFgaClient

    const out = await listAllStores(paged)

    expect(out).toEqual([
      { id: 'a', name: 'something-else' },
      { id: 'store-on-page-2', name: STORE_NAME },
    ])
    expect(calls, 'must actually follow the continuation token, not just accept the first page').toBe(2)
  })
})

describe('a missing binding table is a distinct wait, not a refusal', () => {
  it("resolveStoreBinding answers 'wait-for-migration' before the table exists", async () => {
    await admin`DROP TABLE IF EXISTS openfga_store_binding`
    try {
      const out = await resolveStoreBinding({
        fga: fakeFga({ stores: [], live: new Set() }),
        sql: pool,
        explicitStoreId: undefined,
      })
      expect(out).toEqual({ kind: 'wait-for-migration' })
    } finally {
      // Restore the table for the other tests.
      const { readFileSync } = await import('node:fs')
      const { join, resolve } = await import('node:path')
      const root = resolve(import.meta.dirname, '../../../..')
      const sql = readFileSync(join(root, 'infra/db/migrations/128_openfga_store_binding.sql'), 'utf8')
      await admin.unsafe(sql)
    }
  })
})

describe('resolveStoreBinding, driven end to end against the real binding table', () => {
  it('no binding row, no explicit id, no store found by name → create', async () => {
    const out = await resolveStoreBinding({
      fga: fakeFga({ stores: [], live: new Set() }),
      sql: pool,
      explicitStoreId: undefined,
    })
    expect(out).toEqual({ kind: 'create' })
  })

  it('no binding row, a live store found by name → bound, and the binding row is written', async () => {
    const out = await resolveStoreBinding({
      fga: fakeFga({ stores: [{ id: 'store-1', name: STORE_NAME }], live: new Set(['store-1']) }),
      sql: pool,
      explicitStoreId: undefined,
    })
    expect(out).toEqual({ kind: 'bound', storeId: 'store-1', created: false })
    const witness = await readWitness(pool)
    expect(witness).toEqual({ kind: 'row', witness: { storeId: 'store-1' } })
  })

  it('an explicit id wins without listing stores', async () => {
    const out = await resolveStoreBinding({
      fga: fakeFga({ stores: [{ id: 'store-by-name', name: STORE_NAME }], live: new Set(['store-explicit', 'store-by-name']) }),
      sql: pool,
      explicitStoreId: 'store-explicit',
    })
    expect(out).toEqual({ kind: 'bound', storeId: 'store-explicit', created: false })
  })

  it('refuses two stores named "wikistead", names both and leaves the binding row untouched', async () => {
    const out = await resolveStoreBinding({
      fga: fakeFga({
        stores: [{ id: 'x', name: STORE_NAME }, { id: 'y', name: STORE_NAME }],
        live: new Set(['x', 'y']),
      }),
      sql: pool,
      explicitStoreId: undefined,
    })
    expect(out.kind).toBe('refuse')
    expect((out as { message: string }).message).toMatch(/x/)
    expect((out as { message: string }).message).toMatch(/y/)
    expect(await readWitness(pool)).toEqual({ kind: 'row', witness: null })
  })

  it('binding row names a store that is gone → refuse, and does not silently create a new one', async () => {
    await writeWitness(pool, 'store-lost')
    const out = await resolveStoreBinding({
      fga: fakeFga({ stores: [], live: new Set() }),
      sql: pool,
      explicitStoreId: undefined,
    })
    expect(out.kind).toBe('refuse')
    expect((out as { message: string }).message).toMatch(/store-lost/)
  })

  it('keeps a binding row that matches the live store and rewrites nothing', async () => {
    await writeWitness(pool, 'store-steady')
    const out = await resolveStoreBinding({
      fga: fakeFga({ stores: [{ id: 'store-steady', name: STORE_NAME }], live: new Set(['store-steady']) }),
      sql: pool,
      explicitStoreId: undefined,
    })
    expect(out).toEqual({ kind: 'bound', storeId: 'store-steady', created: false })
  })
})

describe('forgetWitness and the rotate path rebindWitness', () => {
  it('rebindWitness moves the binding (rotate), forgetWitness removes it (the recovery command)', async () => {
    await writeWitness(pool, 'store-original')
    await rebindWitness(pool, 'store-rotated')
    expect(await readWitness(pool)).toEqual({ kind: 'row', witness: { storeId: 'store-rotated' } })

    await forgetWitness(pool)
    expect(await readWitness(pool)).toEqual({ kind: 'row', witness: null })
  })
})

describe('storeExists', () => {
  it('true when getStore answers, false on a 404, and rethrows anything else', async () => {
    const live = fakeFga({ stores: [], live: new Set(['a']) })
    expect(await storeExists(live, 'a')).toBe(true)
    expect(await storeExists(live, 'b')).toBe(false)

    const broken = { getStore: async () => { throw new Error('network down') } } as unknown as OpenFgaClient
    await expect(storeExists(broken, 'a')).rejects.toThrow('network down')
  })
})

describe('concurrent resolution produces one store', () => {
  // Parallel calls on separate connections, as two processes would race.
  it('N callers racing from empty resolve to exactly one created store', async () => {
    let createCalls = 0
    const stores: FgaStoreSummary[] = []
    const live = new Set<string>()
    const racer = {
      listStores: async () => ({ stores: [...stores], continuation_token: '' }),
      getStore: async ({ storeId }: { storeId: string }) => {
        if (!live.has(storeId)) throw new FgaApiNotFoundError({} as never)
        return { id: storeId, name: STORE_NAME, created_at: '', updated_at: '' }
      },
      createStore: async () => {
        createCalls++
        // A slow create widens the race window.
        await new Promise((r) => setTimeout(r, 20))
        const id = `store-race-${createCalls}`
        stores.push({ id, name: STORE_NAME })
        live.add(id)
        return { id }
      },
    } as unknown as OpenFgaClient

    const results = await Promise.all(
      Array.from({ length: 5 }, () => resolveStoreBindingLocked(pool, racer, undefined)),
    )

    expect(createCalls, 'more than one caller created a store').toBe(1)
    const boundIds = new Set(results.map((r) => (r.kind === 'bound' ? r.storeId : r)))
    expect(boundIds.size, `all callers must land on the same store: ${JSON.stringify(results)}`).toBe(1)
    expect(await readWitness(pool)).toEqual({ kind: 'row', witness: { storeId: [...boundIds][0] } })
  })

  // Without the lock the same race creates more than one store.
  it('the same race without the lock creates several stores', async () => {
    let createCalls = 0
    const stores: FgaStoreSummary[] = []
    const live = new Set<string>()
    const racer = {
      listStores: async () => ({ stores: [...stores], continuation_token: '' }),
      getStore: async ({ storeId }: { storeId: string }) => {
        if (!live.has(storeId)) throw new FgaApiNotFoundError({} as never)
        return { id: storeId, name: STORE_NAME, created_at: '', updated_at: '' }
      },
      createStore: async () => {
        createCalls++
        await new Promise((r) => setTimeout(r, 20))
        const id = `store-unlocked-race-${createCalls}`
        stores.push({ id, name: STORE_NAME })
        live.add(id)
        return { id }
      },
    } as unknown as OpenFgaClient

    // The unlocked function, called in parallel.
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        const result = await resolveStoreBinding({ fga: racer, sql: pool, explicitStoreId: undefined })
        if (result.kind === 'create') {
          const { id } = await racer.createStore({ name: STORE_NAME } as never)
          await writeWitness(pool, id).catch(() => {}) // the second writer's insert conflicts, which is expected
        }
      }),
    )
    expect(createCalls, 'the unlocked calls did not race; widen the delay above').toBeGreaterThan(1)
  })
})

// A fake model store that keeps the last written model.
function fakeModelStore(seed?: unknown) {
  const written: { id: string; content: unknown }[] = seed ? [{ id: 'seed', content: seed }] : []
  let writes = 0
  const fga = {
    readAuthorizationModels: async () => {
      const newest = written[written.length - 1]
      return { authorization_models: newest ? [{ id: newest.id, ...(newest.content as object) }] : [] }
    },
    writeAuthorizationModel: async (body: unknown) => {
      writes++
      const id = `written-${writes}`
      written.push({ id, content: body })
      return { authorization_model_id: id }
    },
  } as unknown as OpenFgaClient
  return { fga, writes: () => writes }
}

describe('reconcileModel', () => {
  it('no model in the store at all → writes the DSL and adopts the new id', async () => {
    const { fga, writes } = fakeModelStore()
    const out = await reconcileModel(fga, 'store-1', DSL_A, undefined)
    expect(out.wrote).toBe(true)
    expect(out.modelId).toBe('written-1')
    expect(writes()).toBe(1)
  })

  it('the newest model already matches the DSL → adopts it, writes nothing', async () => {
    const { fga, writes } = fakeModelStore(dslToModel(DSL_A))
    const out = await reconcileModel(fga, 'store-1', DSL_A, undefined)
    expect(out.wrote).toBe(false)
    expect(out.modelId).toBe('seed')
    expect(writes()).toBe(0)
  })

  it('the newest model differs from the DSL → writes the DSL and adopts the new id ', async () => {
    const { fga, writes } = fakeModelStore(dslToModel(DSL_A))
    const out = await reconcileModel(fga, 'store-1', DSL_B, undefined)
    expect(out.wrote).toBe(true)
    expect(out.modelId).toBe('written-1')
    expect(writes()).toBe(1)
  })

  it('an OPENFGA_MODEL_ID that matches what was adopted reports no divergence', async () => {
    const { fga } = fakeModelStore(dslToModel(DSL_A))
    const out = await reconcileModel(fga, 'store-1', DSL_A, 'seed')
    expect(out.expectedButNotAdopted).toBeNull()
  })

  it('reports, never enforces, an OPENFGA_MODEL_ID differing from the adopted one', async () => {
    // The configured id is only reported. Reconciliation runs the same either way.
    const { fga, writes } = fakeModelStore(dslToModel(DSL_A))
    const out = await reconcileModel(fga, 'store-1', DSL_A, 'some-other-model-id')
    expect(out.wrote).toBe(false)
    expect(out.modelId).toBe('seed')
    expect(out.expectedButNotAdopted).toBe('some-other-model-id')
    expect(writes()).toBe(0)
  })
})
