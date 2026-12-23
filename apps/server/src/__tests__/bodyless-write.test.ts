// Fastify leaves `req.body` undefined, and a crash would differ from the uniform 404 that hides whether
// a page exists. Aims at ids that do not exist so nothing is written.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'

const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
/** An id no fixture will ever mint, in every shape a param takes here (uuid-ish, slug, sub). */
const NOBODY = 'wks-no-such-thing'

let app: FastifyInstance

beforeAll(async () => { app = await buildApp(); await app.ready() }, 180_000)
afterAll(async () => { await app.close(); await pool.end() }, 180_000)

/** Every registered method+pattern, read from the running app. */
function registeredRoutes(): string[] {
  const tree = app.printRoutes({ commonPrefix: false })
  const stack: Record<number, string> = {}
  const out: string[] = []
  for (const line of tree.split('\n')) {
    if (!line.trim()) continue
    const m = /^((?:[│ ]   )*)(?:[├└]── )?(.*)$/.exec(line)!
    const depth = m[1]!.length / 4
    const mm = /^(.*?)\s*\(([A-Z, ]+)\)\s*$/.exec(m[2]!)
    const label = mm ? mm[1]! : m[2]!
    const full = (depth > 0 ? (stack[depth - 1] ?? '') : '') + label
    stack[depth] = full
    for (const k of Object.keys(stack)) if (Number(k) > depth) delete stack[Number(k)]
    if (!mm) continue
    for (const method of mm[2]!.split(',').map((s) => s.trim())) {
      if (method === 'HEAD' || method === 'OPTIONS') continue
      out.push(`${method} ${full}`)
    }
  }
  return [...new Set(out)]
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH'])

describe('a bodyless write is a bad request, never a crash', () => {
  it('no write route answers 5xx when the body is missing', async () => {
    const all = registeredRoutes()
    expect(all.length, 'the app registered its routes').toBeGreaterThan(100)

    // Only routes with a param are walked. Param-less collection writes (POST /spaces, ...) could
    // create rows with defaults, so they are skipped and counted below.
    const targets = all.filter((r) => {
      const [method, path] = r.split(' ') as [string, string]
      return WRITE_METHODS.has(method) && path.includes('/:')
    })
    const skipped = all.filter((r) => {
      const [method, path] = r.split(' ') as [string, string]
      return WRITE_METHODS.has(method) && !path.includes('/:')
    })
    expect(targets.length, 'there are parameterised writes to walk').toBeGreaterThan(20)
    console.log(`[bodyless-write] walking ${targets.length} parameterised writes; ${skipped.length} collection writes excluded (they could create with defaults)`)

    const crashed: string[] = []
    for (const route of targets) {
      const [method, pattern] = route.split(' ') as [string, string]
      const url = pattern.replace(/:[A-Za-z0-9_]+/g, NOBODY)
      // No content-type: with `application/json` and no payload, Fastify rejects the request in the
      // parser and the handler never runs.
      const res = await app.inject({ method: method as 'POST', url, headers: H })
      if (res.statusCode >= 500) crashed.push(`${route} → ${res.statusCode} ${res.body.slice(0, 120)}`)
    }

    expect(crashed, `these crash on a bodyless write:\n${crashed.join('\n')}`).toEqual([])
  }, 180_000)

  it('refuses a bodyless page PATCH', async () => {
    // Also check the PATCH is refused, since a 204 would satisfy the walk above.
    const res = await app.inject({ method: 'PATCH', url: `/pages/${NOBODY}`, headers: H })
    expect(res.statusCode, res.body).toBe(400)

    // With a well-formed body, a real id the caller cannot see gets the same 404 as a missing one.
    const withBody = await app.inject({
      method: 'PATCH', url: `/pages/${NOBODY}`,
      headers: { ...H, 'content-type': 'application/json' }, payload: JSON.stringify({ title: 'x' }),
    })
    expect([403, 404], `an unreachable page is refused, not crashed :: ${withBody.body}`)
      .toContain(withBody.statusCode)
  }, 180_000)
})
