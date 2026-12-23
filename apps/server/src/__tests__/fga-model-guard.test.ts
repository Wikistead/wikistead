// `resolveFgaForBoot`: finding or creating the store and reconciling the model, including drift.
// Runs against real OpenFGA and Postgres.
import { describe, it, expect, afterEach, afterAll } from 'vitest'
import { OpenFgaClient } from '@openfga/sdk'
import { pool } from '../db/pool.js'
import { resolveFgaForBoot } from '../openfga-guard.js'
import { writeWitness } from '../openfga-resolve.js'

const BASE = {
  NODE_ENV: 'test',
  OPENFGA_API_URL: process.env.OPENFGA_API_URL,
  OPENFGA_STORE_ID: process.env.OPENFGA_STORE_ID,
  OPENFGA_MODEL_ID: process.env.OPENFGA_MODEL_ID,
} as NodeJS.ProcessEnv

const fast = { tries: 1, delayMs: 0 }

function capture() {
  const lines: string[] = []
  return { lines, log: (line: string) => lines.push(line) }
}

const admin = new OpenFgaClient({ apiUrl: BASE.OPENFGA_API_URL! })
const scratchStores: string[] = []
afterAll(async () => {
  for (const storeId of scratchStores) {
    await new OpenFgaClient({ apiUrl: BASE.OPENFGA_API_URL!, storeId }).deleteStore().catch(() => {})
  }
})

// Each test starts without a stored binding, since a leftover one changes which branch is taken.
afterEach(async () => {
  await pool`DELETE FROM openfga_store_binding`.catch(() => {})
})

async function scratchStoreWithForeignModel(): Promise<string> {
  const { id: storeId } = await admin.createStore({ name: `fga-model-guard-scratch-${Date.now().toString(36)}-${scratchStores.length}` })
  scratchStores.push(storeId)
  await new OpenFgaClient({ apiUrl: BASE.OPENFGA_API_URL!, storeId }).writeAuthorizationModel({
    schema_version: '1.1',
    type_definitions: [{ type: 'user' }],
  } as never)
  return storeId
}

describe('resolveFgaForBoot (model drift guard)', () => {
  it('adopts the configured matching store and logs both ids', async () => {
    const { lines, log } = capture()
    await expect(resolveFgaForBoot(BASE, pool, { ...fast, log })).resolves.toBeUndefined()
    expect(lines[0]).toMatch(new RegExp(`store=${BASE.OPENFGA_STORE_ID} \\(given\\), model=.* \\(found\\)`))
  })

  it('finds the store by name without OPENFGA_STORE_ID', async () => {
    const { lines, log } = capture()
    const { OPENFGA_STORE_ID, ...withoutExplicitId } = BASE
    await expect(resolveFgaForBoot(withoutExplicitId as NodeJS.ProcessEnv, pool, { ...fast, log })).resolves.toBeUndefined()
    expect(lines[0]).toMatch(new RegExp(`store=${OPENFGA_STORE_ID} \\(found\\), model=.* \\(found\\)`))
  })

  it('refuses when the recorded store is not the one that would be used', async () => {
    // A recorded store that differs from the one found by name is a mismatch and is never silently recreated. The
    // SDK validates storeId as a ULID client-side, so the fake id must be ULID-shaped.
    const goneStoreId = '01HZZZZZZZZZZZZZZZZZZZZZZZ'
    await writeWitness(pool, goneStoreId)
    const { OPENFGA_STORE_ID: _unused, ...withoutExplicitId } = BASE
    await expect(resolveFgaForBoot(withoutExplicitId as NodeJS.ProcessEnv, pool, fast)).rejects.toThrow(
      new RegExp(`bound to store ${goneStoreId}.*pointed at store`, 's'),
    )
  })

  it('runs in production, where the skip flag does not hide an unreachable OpenFGA', async () => {
    // The skip flag only skips the read-back after a write. An unreachable OpenFGA must still fail.
    const offline = { ...BASE, OPENFGA_API_URL: 'http://127.0.0.1:1' }
    await expect(resolveFgaForBoot({ ...offline, NODE_ENV: 'production' }, pool, fast)).rejects.toThrow()
    await expect(resolveFgaForBoot({ ...offline, WIKISTEAD_SKIP_FGA_MODEL_GUARD: '1' }, pool, fast)).rejects.toThrow()
  })

  it('reports, but does not refuse, a mismatched OPENFGA_MODEL_ID', async () => {
    // The newest model is adopted regardless. Failing on a stale id would turn a routine store recreate
    // into an outage.
    const bogusModelId = '01H5M3YCPQ3ZHWT1J8RYATM4WN'
    const { lines, log } = capture()
    await expect(
      resolveFgaForBoot({ ...BASE, OPENFGA_MODEL_ID: bogusModelId }, pool, { ...fast, log }),
    ).resolves.toBeUndefined()
    expect(lines[0]).toMatch(new RegExp(`\\(found\\) \\(OPENFGA_MODEL_ID expected ${bogusModelId}, not adopted\\)`))
  })

  it('writes and adopts this DSL when the newest model differs', async () => {
    // The foreign model goes into a scratch store, never the shared one.
    const storeId = await scratchStoreWithForeignModel()
    const { lines, log } = capture()
    await expect(
      resolveFgaForBoot({ ...BASE, OPENFGA_STORE_ID: storeId, OPENFGA_MODEL_ID: undefined }, pool, { ...fast, log }),
    ).resolves.toBeUndefined()
    expect(lines[0]).toMatch(new RegExp(`store=${storeId} \\(given\\), model=.* \\(written\\)`))
  })

  it('logs the skip flag only when it skipped something', async () => {
    const wrote = await scratchStoreWithForeignModel()
    const skipped = capture()
    await resolveFgaForBoot(
      { ...BASE, OPENFGA_STORE_ID: wrote, OPENFGA_MODEL_ID: undefined, WIKISTEAD_SKIP_FGA_MODEL_GUARD: '1' },
      pool,
      { ...fast, log: skipped.log },
    )
    expect(skipped.lines[0], 'a write under the flag must say so').toMatch(/WIKISTEAD_SKIP_FGA_MODEL_GUARD=1: this write was not verified/)

    // Each call binds a different store, so clear the binding to avoid the mismatch refusal.
    await pool`DELETE FROM openfga_store_binding`
    const verified = capture()
    const alsoWrote = await scratchStoreWithForeignModel()
    await resolveFgaForBoot(
      { ...BASE, OPENFGA_STORE_ID: alsoWrote, OPENFGA_MODEL_ID: undefined },
      pool,
      { ...fast, log: verified.log },
    )
    expect(verified.lines[0], 'a write that was actually verified must not claim otherwise').not.toMatch(/not verified/)

    await pool`DELETE FROM openfga_store_binding`
    // BASE already matches, so nothing is written and the flag logs nothing.
    const flaggedNoWrite = capture()
    await resolveFgaForBoot({ ...BASE, WIKISTEAD_SKIP_FGA_MODEL_GUARD: '1' }, pool, { ...fast, log: flaggedNoWrite.log })
    expect(flaggedNoWrite.lines[0], 'the flag is silent when there was nothing to skip').not.toMatch(/not verified/)
  })

  // The drift scenarios above must not touch the shared store.
  it('leaves the shared store\'s newest model intact', async () => {
    const fga = new OpenFgaClient({ apiUrl: BASE.OPENFGA_API_URL!, storeId: BASE.OPENFGA_STORE_ID! })
    const { authorization_models } = await fga.readAuthorizationModels({ pageSize: 1 })
    const types = (authorization_models?.[0]?.type_definitions ?? []).map((t) => t.type)
    expect(types, 'the newest model in the shared store is a stub').toContain('tenant')
  })
})
