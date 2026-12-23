// The unsubscribe form posts through the edge route table, where a bare path would hit the SPA.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { mintUnsubToken } from '@wikistead/auth'
import { buildApp } from '../app.js'
// Typed via the sibling origin-routes.d.mts ambient declaration (the .mjs itself ships no types).
import { ORIGIN_ROUTES } from '../../../../infra/routes/origin-routes.mjs'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const SUB = `unsubform-${STAMP}`
const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const host = { host: 'dev.localhost' }

/** The path Fastify actually serves this handler at, per this same file's `app.get`/`app.post` calls. */
const REGISTERED_SERVER_PATH = '/email/unsubscribe'

/**
 * Resolve a browser path the way the edge does: longest matching row wins, `strip` removes the
 * prefix, and no match means the `/` catch-all (the SPA).
 */
function resolveThroughEdge(path: string): { upstream: string; serverPath: string } {
  const candidates = ORIGIN_ROUTES.filter((r) => path === r.path || path.startsWith(`${r.path}/`))
  const route = candidates.sort((a, b) => b.path.length - a.path.length)[0]
  if (!route) return { upstream: 'web', serverPath: path } // unmatched → the `/` catch-all → the SPA
  return { upstream: route.upstream, serverPath: route.strip ? path.slice(route.path.length) : path }
}

let app: FastifyInstance

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await adminPool`INSERT INTO members (tenant_id, sub, display_name, email) VALUES (${TENANT}, ${SUB}, ${SUB}, ${`${SUB}@t.test`})`
}, 60_000)

afterAll(async () => {
  await adminPool`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${SUB}`.catch(() => {})
  await app.close(); await adminPool.end(); await pool.end()
}, 60_000)

describe('unsubscribe form action routing', () => {
  it('the form action resolves to the registered server route', async () => {
    const token = await mintUnsubToken(cfg, { tenantId: TENANT, sub: SUB, action: 'immediate' })
    const page = await app.inject({ method: 'GET', url: `/email/unsubscribe?token=${encodeURIComponent(token)}`, headers: host })
    expect(page.statusCode).toBe(200)

    const actionMatch = /<form method="post" action="([^"]+)">/.exec(page.body)
    expect(actionMatch, 'the confirmation page must render exactly one POST form').not.toBeNull()
    const action = actionMatch![1]!.replace(/&amp;/g, '&') // the handler HTML-escapes the attribute

    const pathname = new URL(action, 'https://x.test').pathname
    const resolved = resolveThroughEdge(pathname)

    // Otherwise the button would post to the SPA.
    expect(resolved.upstream, `action "${action}" must route to the server, not the SPA or collab`).toBe('server')
    expect(resolved.serverPath, 'server path matches the registered route').toBe(REGISTERED_SERVER_PATH)
  }, 60_000)
})
