// The confirmation gate's pub/sub handoff against a real Valkey. The streaming request and the
// confirm POST can land on different server instances.
import { describe, it, expect, afterAll } from 'vitest'
import IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'
import { waitForConfirmation, resolveConfirmation } from '../ai/confirmation-gate.js'

const valkey = new IORedis(process.env.VALKEY_URL!)
const TOOL_CALL_ID = 't1'

afterAll(async () => {
  valkey.disconnect()
})

describe('confirmation gate over Valkey pub/sub', () => {
  it('resolves a matching waiter with true and reports delivery', async () => {
    const invocationId = randomUUID()
    const waiter = waitForConfirmation(valkey, invocationId, 'tenant_dev', 'u1', TOOL_CALL_ID, 5000)
    // let the subscription establish before publishing
    await new Promise((r) => setTimeout(r, 50))
    const delivered = await resolveConfirmation(valkey, invocationId, 'tenant_dev', 'u1', TOOL_CALL_ID, true)
    expect(delivered).toBe(true)
    expect(await waiter).toBe(true)
  })

  it('resolves a matching waiter with false on decline', async () => {
    const invocationId = randomUUID()
    const waiter = waitForConfirmation(valkey, invocationId, 'tenant_dev', 'u1', TOOL_CALL_ID, 5000)
    await new Promise((r) => setTimeout(r, 50))
    await resolveConfirmation(valkey, invocationId, 'tenant_dev', 'u1', TOOL_CALL_ID, false)
    expect(await waiter).toBe(false)
  })

  it('ignores a decision from a different user', async () => {
    const invocationId = randomUUID()
    const waiter = waitForConfirmation(valkey, invocationId, 'tenant_dev', 'u1', TOOL_CALL_ID, 200)
    await new Promise((r) => setTimeout(r, 50))
    // a forged decision on the same invocation id
    await resolveConfirmation(valkey, invocationId, 'tenant_dev', 'someone-else', TOOL_CALL_ID, true)
    expect(await waiter, 'mismatched userId is ignored').toBe(false)
  })

  it('ignores a decision from a different tenant', async () => {
    const invocationId = randomUUID()
    const waiter = waitForConfirmation(valkey, invocationId, 'tenant_dev', 'u1', TOOL_CALL_ID, 200)
    await new Promise((r) => setTimeout(r, 50))
    await resolveConfirmation(valkey, invocationId, 'tenant_other', 'u1', TOOL_CALL_ID, true)
    expect(await waiter).toBe(false)
  })

  // A stale confirm must not apply to the next confirm-required call in the same invocation.
  it('ignores a decision for a different tool call id', async () => {
    const invocationId = randomUUID()
    const waiter = waitForConfirmation(valkey, invocationId, 'tenant_dev', 'u1', 'the-real-pending-call', 200)
    await new Promise((r) => setTimeout(r, 50))
    await resolveConfirmation(valkey, invocationId, 'tenant_dev', 'u1', 'an-earlier-call', true)
    expect(await waiter, 'a mismatched toolCallId must never unblock a different pending call').toBe(false)
  })

  it('times out to false when nobody answers', async () => {
    const invocationId = randomUUID()
    const started = Date.now()
    const result = await waitForConfirmation(valkey, invocationId, 'tenant_dev', 'u1', TOOL_CALL_ID, 100)
    expect(result).toBe(false)
    expect(Date.now() - started).toBeGreaterThanOrEqual(90)
  })

  it('reports no delivery when nobody is waiting', async () => {
    const delivered = await resolveConfirmation(valkey, randomUUID(), 'tenant_dev', 'u1', TOOL_CALL_ID, true)
    expect(delivered).toBe(false)
  })
})
