// The store error logs candidate count, relation and type for operators. The 500 response must not carry
// them: the count reveals how many pages exist, private ones included.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { filterAuthorized } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'

// Errors every item in the batch, as a saturated OpenFGA does.
const silentStore = {
  batchCheck: async (body: { checks: { object: string; correlationId?: string }[] }) => ({
    result: body.checks.map((c) => ({
      allowed: false, request: c, correlationId: c.correlationId!,
      error: { internal_error: 'deadline_exceeded', message: 'context deadline exceeded' },
    })),
  }),
} as unknown as OpenFgaClient

let app: FastifyInstance
let thrown: string

beforeAll(async () => {
  app = await buildApp()
  app.get('/__store_error_probe', async () => {
    await filterAuthorized(silentStore, 'user:u', 'manage', ['p1', 'p2', 'p3'], undefined, 'space')
    return { unreachable: true }
  })
  await app.ready()
  thrown = await filterAuthorized(silentStore, 'user:u', 'manage', ['p1', 'p2', 'p3'], undefined, 'space')
    .then(() => '(did not throw)').catch((e: unknown) => String((e as Error).message))
}, 120_000)

afterAll(async () => { await app?.close() })

describe('authz store error redaction', () => {
  it('the thrown message includes the detail for the operator log', () => {
    expect(thrown, 'names the relation').toMatch(/access_manager|manage/)
    expect(thrown, 'names the check count').toMatch(/\b3\b/)
  })

  it('the response omits the count, relation and resource type', async () => {
    // Without a tenant Host header the request gets 404 before reaching the route.
    const res = await app.inject({ method: 'GET', url: '/__store_error_probe', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
    expect(res.statusCode).toBe(500)
    const body = res.body
    expect(body, `the candidate count reached the client:\n${body}`).not.toMatch(/\b3\b/)
    expect(body, `an FGA relation name reached the client:\n${body}`).not.toMatch(/access_manager|manage/)
    expect(body, `the resource type reached the client:\n${body}`).not.toMatch(/space/)
    expect(JSON.parse(body).code).toBe('authz_store_error')
  })
})
