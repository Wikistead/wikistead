// The rotating process still has the old OPENFGA_STORE_ID, which beats `--env-file`. Unless the child env
// is overridden, the seeds land in the old store and every request fails as "not a member".
import { describe, it, expect } from 'vitest'
import { resolve } from 'node:path'
// @ts-expect-error plain .mjs module
import { rotateStore, postBootstrapEnv, seedTuples, seedPresence, unseededMessage } from '../../../../scripts/server-test-store.mjs'

const RETIRED = { OPENFGA_STORE_ID: 'store_retired', OPENFGA_MODEL_ID: 'model_retired' }
const NEW = { storeId: 'store_new', modelId: 'model_new' }

type Step = { cmd: string; env: NodeJS.ProcessEnv }

/** Runs the real `rotateStore`, recording the input of each step. */
function record(env: NodeJS.ProcessEnv = { ...RETIRED, PATH: '/usr/bin' }) {
  const steps: Step[] = []
  const written: { path: string; body: string }[] = []
  const runner = {
    run: (cmd: string, childEnv: NodeJS.ProcessEnv) => { steps.push({ cmd, env: childEnv }) },
    capture: (cmd: string, childEnv: NodeJS.ProcessEnv) => {
      steps.push({ cmd, env: childEnv })
      return `created store: ${NEW.storeId}\nOPENFGA_STORE_ID=${NEW.storeId}\nOPENFGA_MODEL_ID=${NEW.modelId}\n`
    },
    write: (path: string, body: string) => { written.push({ path, body }) },
  }
  const out = rotateStore({
    repo: '/repo',
    ports: { offset: 2, pg: 5634, valkey: 6581, fgaHttp: 8292, meili: 7902, s3: 9203, smtp: 1227, mailpit: 8227 },
    env,
    localEnvPath: '/repo/.env.server-test.local',
    runner,
  })
  return { steps, written, out }
}

const after = (steps: Step[]) => steps.slice(steps.findIndex((s) => s.cmd.includes('bootstrap.ts')) + 1)

describe('store rotation', () => {
  it('passes the new store to every step after the bootstrap', () => {
    const { steps } = record()
    const later = after(steps)
    expect(later.length, 'expected seeds and prune after bootstrap').toBeGreaterThanOrEqual(3)
    for (const step of later) {
      expect(step.env.OPENFGA_STORE_ID, `${step.cmd} got the old store`).toBe(NEW.storeId)
      expect(step.env.OPENFGA_MODEL_ID, `${step.cmd} got the old model`).toBe(NEW.modelId)
    }
  })

  it('runs the FGA seed', () => {
    const seed = record().steps.find((s) => s.cmd.includes('openfga/seed.ts'))
    expect(seed, 'FGA seed step missing').toBeDefined()
    expect(seed!.env.OPENFGA_STORE_ID).toBe(NEW.storeId)
  })

  // The retirement runs before the new store exists, so it alone uses the old id.
  it('retires the old store first', () => {
    const { steps } = record()
    const reset = steps.find((s) => s.cmd.includes('reset-test-store.ts'))
    expect(reset, 'reset step missing').toBeDefined()
    expect(reset!.env.OPENFGA_STORE_ID).toBe(RETIRED.OPENFGA_STORE_ID)
  })

  it('writes the new ids to the local env file', () => {
    const { written, out } = record()
    expect(out).toEqual(NEW)
    expect(written).toHaveLength(1)
    expect(written[0].body).toContain(`OPENFGA_STORE_ID=${NEW.storeId}`)
    expect(written[0].body).toContain(`OPENFGA_MODEL_ID=${NEW.modelId}`)
  })

  it('overrides a stale store id in the incoming environment', () => {
    expect(postBootstrapEnv(RETIRED, NEW)).toMatchObject({
      OPENFGA_STORE_ID: NEW.storeId,
      OPENFGA_MODEL_ID: NEW.modelId,
    })
    // an environment without a store id also gets the new one
    expect(postBootstrapEnv({ PATH: '/usr/bin' }, NEW).OPENFGA_STORE_ID).toBe(NEW.storeId)
  })
})

// A store can also be emptied by other means, so the run checks for the seed tuples before starting.
describe('unseeded store check', () => {
  const ENV = { OPENFGA_API_URL: 'http://fga', OPENFGA_STORE_ID: 'store_1', OPENFGA_MODEL_ID: 'model_1' }
  const TUPLES = [{ user: 'user:dev-user', relation: 'member', object: 'tenant:tenant_dev' }]
  const answering = (answers: Record<string, unknown>[]) => {
    const calls: Record<string, unknown>[] = []
    let i = 0
    const fetchImpl = async (_url: string, init: { body: string }) => {
      calls.push(JSON.parse(init.body))
      return { json: async () => answers[Math.min(i++, answers.length - 1)] }
    }
    return { fetchImpl, calls }
  }

  it('passes for a seeded store', async () => {
    const { fetchImpl } = answering([{ allowed: true }])
    expect(await seedPresence({ env: ENV, tuples: TUPLES, fetchImpl })).toEqual({ verdict: 'present' })
  })

  it('reports missing with the fix command when the tuple is absent', async () => {
    const { fetchImpl } = answering([{ allowed: false }])
    const presence = await seedPresence({ env: ENV, tuples: TUPLES, fetchImpl })
    expect(presence.verdict).toBe('missing')
    const said = unseededMessage(presence.missing)
    expect(said).toContain('user:dev-user member tenant:tenant_dev')
    expect(said).toContain('Recover: pnpm setup:server-test')
    // The message lists all three symptoms.
    expect(said).toContain('401')
    expect(said).toContain('space creation is restricted')
    expect(said).toContain('not a member of this tenant')
  })

  // A store whose newest model is a test stub answers with `validation_error`, which is a different
  // problem from an empty store.
  it('reports unknown when the store does not answer', async () => {
    const { fetchImpl } = answering([{ code: 'validation_error', message: "invalid relation: type 'tenant' not found" }])
    const presence = await seedPresence({ env: ENV, tuples: TUPLES, fetchImpl })
    expect(presence.verdict).toBe('unknown')
    expect(presence.why).toContain('validation_error')

    const thrown = { fetchImpl: async () => { throw new Error('ECONNREFUSED') } }
    expect((await seedPresence({ env: ENV, tuples: TUPLES, ...thrown })).verdict).toBe('unknown')
    // a tree without an isolated stack is not a failure either
    expect((await seedPresence({ env: {}, tuples: TUPLES, fetchImpl })).verdict).toBe('unknown')
  })

  // Without a model id OpenFGA uses the newest model, which may be a test stub.
  it('passes the model id to the probe', async () => {
    const { fetchImpl, calls } = answering([{ allowed: true }])
    await seedPresence({ env: ENV, tuples: TUPLES, fetchImpl })
    expect(calls[0].authorization_model_id).toBe('model_1')
  })

  // Read from the seed script so the list cannot drift.
  it('reads the expected tuples from the seed script', () => {
    const found = seedTuples(resolve(import.meta.dirname, '../../../..')) as { user: string; relation: string; object: string }[]
    expect(found, 'seed tuples not found').toBeTruthy()
    expect(found).toContainEqual({ user: 'user:dev-user', relation: 'member', object: 'tenant:tenant_dev' })
    expect(found.length, 'expected the whole first block').toBeGreaterThan(3)
    expect(seedTuples('/nowhere'), 'an unreadable seed is not an empty seed').toBeNull()
  })
})
