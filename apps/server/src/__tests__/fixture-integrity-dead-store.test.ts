// A deleted OpenFGA store answers `/read` with 200 and no tuples, so the fixture check verifies the store
// exists first. Imported at run time because the harness is outside this rootDir.
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

type FixtureIntegrity = { missing: string[]; unreadable: string[] }
// The store id is passed in, because `.env.e2e.local` exists only after `setup:e2e` and without it the check
// returns before reading anything.
const ENV = { apiUrl: 'http://localhost:8081', storeId: '01TESTSTORE0000000000000000' }
let coreFixtureIntegrity: (env?: { apiUrl: string; storeId: string }) => Promise<FixtureIntegrity>

const ROOT = resolve(import.meta.dirname, '../../../..')

beforeAll(async () => {
  const mod = (await import(pathToFileURL(resolve(ROOT, 'tests/e2e/fixtures.ts')).href)) as {
    coreFixtureIntegrity: typeof coreFixtureIntegrity
  }
  coreFixtureIntegrity = mod.coreFixtureIntegrity
  expect(coreFixtureIntegrity, 'the harness exports the function this file measures').toBeTypeOf('function')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('coreFixtureIntegrity with a missing store', () => {
  it('store 404 reports every anchor unreadable and none missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        // The store-existence check (the bare store URL) comes before any /read.
        if (!url.includes('/read')) return { ok: false, status: 404 } as Response
        throw new Error('coreFixtureIntegrity asked a read after the store answered 404; it must not')
      }),
    )
    const { missing, unreadable } = await coreFixtureIntegrity(ENV)
    expect(missing, 'a dead store reports nothing missing').toEqual([])
    expect(unreadable.length, 'every anchor must be reported, all as unreadable').toBeGreaterThanOrEqual(10)
    expect(unreadable.every((u) => u.includes('does not exist')), unreadable.join('\n')).toBe(true)
  })

  it('a live store still reports a deleted anchor as missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/read')) return { ok: true, status: 200 } as Response
        return { ok: true, status: 200, json: async () => ({ tuples: [] }) } as unknown as Response
      }),
    )
    const { missing, unreadable } = await coreFixtureIntegrity(ENV)
    expect(unreadable, 'a live store must not be reported unreadable').toEqual([]);
    expect(missing.length, 'a live store answering empty must still name the missing anchors').toBeGreaterThanOrEqual(10)
  })

  it('a live store with every anchor present reports neither missing nor unreadable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/read')) return { ok: true, status: 200 } as Response
        return { ok: true, status: 200, json: async () => ({ tuples: [{ key: {} }] }) } as unknown as Response
      }),
    )
    const { missing, unreadable } = await coreFixtureIntegrity(ENV)
    expect({ missing, unreadable }).toEqual({ missing: [], unreadable: [] })
  })
})
