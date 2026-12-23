import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { mintGuestToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, syncPageLinks, getLocalGraph } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
let tenant: Tenant
let db: TenantDb
let spaceId: string
const ids: string[] = []
// P→A, P→B, C→P, H→P (H hidden from LIMITED), A→B, B→D, H→E (E reachable only through H).
// X1..X26→P pad depth 1 past the 30-node cap.
let P!: string, A!: string, B!: string, C!: string, D!: string, E!: string, H!: string, ISO!: string, F3!: string
const LIMITED = 'user:graph-limited-viewer'

async function mk(title: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })
  ids.push(p.id)
  return p.id
}

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'local-graph-space' })
  spaceId = space.id
  P = await mk('P'); A = await mk('A'); B = await mk('B'); C = await mk('C')
  D = await mk('D'); E = await mk('E'); H = await mk('Hhidden'); ISO = await mk('Isolated')
  F3 = await mk('F3hop') // D→F3: a 3-hop node, visible only at depth 3
  const xs: string[] = []
  for (let i = 1; i <= 26; i++) xs.push(await mk(`X${i}`))
  const edges: [string, string[]][] = [
    [P, [A, B]], [C, [P]], [H, [P, E]], [A, [B]], [B, [D]], [D, [F3]],
    ...xs.map((x): [string, string[]] => [x, [P]]),
  ]
  for (const [from, tos] of edges) {
    const md = tos.map((t) => `[x](/p/${t})`).join(' ')
    await db.tx(async (tx) => syncPageLinks(tx, tenant.id, from, md))
  }
  // LIMITED sees everything except H and the X padding pages.
  await writeTuples(fgaClient, [P, A, B, C, D, E, F3].map((id) => ({ user: LIMITED, relation: 'view_direct', object: `page:${id}` })))
}, 120_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
}, 60_000)

const edgeKeys = (r: { edges: { from: string; to: string }[] }) => r.edges.map((e) => `${e.from}>${e.to}`)
const nodeIds = (r: { nodes: { id: string }[] }) => r.nodes.map((n) => n.id)

describe('getLocalGraph (neighbourhood shape)', () => {
  it('depth=1 returns only edges touching the center', async () => {
    const g = await getLocalGraph(db, fgaClient, { pageId: P, depth: 1, subject: LIMITED })
    expect(g.center).toBe(P)
    expect(edgeKeys(g)).toEqual(expect.arrayContaining([`${P}>${A}`, `${P}>${B}`, `${C}>${P}`]))
    expect(edgeKeys(g)).not.toContain(`${A}>${B}`) // an edge between neighbours of P
    expect(nodeIds(g)).not.toContain(D) // 2-hop node absent at depth 1
    // every returned node carries its title (the renderer never fetches per-node)
    expect(g.nodes.find((n) => n.id === A)?.title).toBe('A')
  })

  it('depth=2 adds edges among and from neighbours, not the 3-hop node', async () => {
    const g = await getLocalGraph(db, fgaClient, { pageId: P, depth: 2, subject: LIMITED })
    expect(edgeKeys(g)).toEqual(expect.arrayContaining([`${A}>${B}`, `${B}>${D}`]))
    expect(nodeIds(g)).toContain(D)
    expect(nodeIds(g)).not.toContain(F3) // 3-hop, excluded at depth 2
  })

  // depth 3.
  it('depth=3 reaches the 3-hop node (P→B→D→F3)', async () => {
    const g = await getLocalGraph(db, fgaClient, { pageId: P, depth: 3, subject: LIMITED })
    expect(edgeKeys(g)).toEqual(expect.arrayContaining([`${D}>${F3}`]))
    expect(nodeIds(g)).toContain(F3)
  })

  it('nodes carry only id, title and spaceId, never the space name', async () => {
    const g = await getLocalGraph(db, fgaClient, { pageId: P, depth: 3, subject: LIMITED })
    for (const n of g.nodes) {
      expect(Object.keys(n).sort()).toEqual(['id', 'spaceId', 'title'])
      expect(n.spaceId).toBe(spaceId)
    }
    // The serialized payload never contains the space name.
    expect(JSON.stringify(g)).not.toContain('local-graph-space')
  })

  it('an isolated page still returns its center node (no edges)', async () => {
    const g = await getLocalGraph(db, fgaClient, { pageId: ISO, depth: 1, subject: 'user:dev-user' })
    expect(g.edges.filter((e) => e.from === ISO || e.to === ISO)).toEqual([])
    expect(nodeIds(g)).toContain(ISO)
    expect(g.nodes.find((n) => n.id === ISO)?.title).toBe('Isolated')
  })
})

describe('getLocalGraph requires both endpoints to be viewable', () => {
  it('an unviewable page is absent as a node, along with its edges', async () => {
    const g1 = await getLocalGraph(db, fgaClient, { pageId: P, depth: 1, subject: LIMITED })
    expect(nodeIds(g1)).not.toContain(H)
    expect(edgeKeys(g1)).not.toContain(`${H}>${P}`)
    expect(g1.nodes.map((n) => n.title)).not.toContain('Hhidden') // never a title leak
  })

  it('a page reachable only through an unviewable page disappears too', async () => {
    const g2 = await getLocalGraph(db, fgaClient, { pageId: P, depth: 2, subject: LIMITED })
    expect(nodeIds(g2)).not.toContain(H)
    expect(nodeIds(g2)).not.toContain(E) // E is viewable, but its only edge H→E has a hidden endpoint
    expect(edgeKeys(g2)).not.toContain(`${H}>${E}`)
  })

  it('depth=3 leaks nothing either', async () => {
    const g3 = await getLocalGraph(db, fgaClient, { pageId: P, depth: 3, subject: LIMITED })
    expect(nodeIds(g3)).not.toContain(H)
    expect(nodeIds(g3)).not.toContain(E)
    expect(g3.nodes.map((n) => n.title)).not.toContain('Hhidden')
    expect(edgeKeys(g3)).not.toContain(`${H}>${P}`)
    expect(edgeKeys(g3)).not.toContain(`${H}>${E}`)
  })

  it('the creator does see H and E', async () => {
    const g = await getLocalGraph(db, fgaClient, { pageId: P, depth: 2, subject: 'user:dev-user' })
    expect(nodeIds(g)).toEqual(expect.arrayContaining([H, E]))
    expect(edgeKeys(g)).toEqual(expect.arrayContaining([`${H}>${P}`, `${H}>${E}`]))
  })

  it('an unviewable center is a 404, never an empty graph', async () => {
    await expect(getLocalGraph(db, fgaClient, { pageId: P, depth: 1, subject: 'user:nobody-here' }))
      .rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('getLocalGraph (post-filter node cap)', () => {
  it('caps depth=1 at 30 nodes, keeps the center and reports hiddenCount', async () => {
    // The creator sees P's whole depth-1 neighbourhood: P + A,B,C,H + X1..X26 = 31 viewable nodes > 30 cap.
    const g = await getLocalGraph(db, fgaClient, { pageId: P, depth: 1, subject: 'user:dev-user' })
    expect(g.nodes.length).toBe(30)
    expect(g.hiddenCount).toBe(1)
    expect(nodeIds(g)).toContain(P)
    // no dangling edge after the cap: every edge endpoint is a returned node
    const kept = new Set(nodeIds(g))
    for (const e of g.edges) {
      expect(kept.has(e.from)).toBe(true)
      expect(kept.has(e.to)).toBe(true)
    }
  })

  it('the cap applies after the view filter', async () => {
    const g = await getLocalGraph(db, fgaClient, { pageId: P, depth: 1, subject: LIMITED })
    expect(g.hiddenCount).toBe(0)
    expect(g.nodes.length).toBeLessThan(30)
  })
})

describe('GET /pages/:id/graph route (members only)', () => {
  let app: FastifyInstance
  let guestTok: string
  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    guestTok = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: 'tenant_dev', shareLinkId: 'demo_view_perm', resource: { type: 'page', id: 'demo' }, capability: 'view' })
  }, 30_000)
  afterAll(async () => { await app.close() }, 30_000)

  it('a member gets the graph (200), depth defaults to 1', async () => {
    const res = await app.inject({ method: 'GET', url: '/pages/demo/graph', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(Array.isArray(body.nodes)).toBe(true)
    expect(Array.isArray(body.edges)).toBe(true)
  })

  it('depth is clamped server-side, never a 500', async () => {
    const H2 = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
    const d3 = await app.inject({ method: 'GET', url: `/pages/${P}/graph?depth=3`, headers: H2 })
    const d9 = await app.inject({ method: 'GET', url: `/pages/${P}/graph?depth=9`, headers: H2 })
    expect(d3.statusCode).toBe(200)
    expect(d9.statusCode).toBe(200)
    expect(new Set(d9.json().nodes.map((n: { id: string }) => n.id)))
      .toEqual(new Set(d3.json().nodes.map((n: { id: string }) => n.id))) // 9 → clamped to the depth-3 graph
    const garbage = await app.inject({ method: 'GET', url: `/pages/${P}/graph?depth=abc`, headers: H2 })
    expect(garbage.statusCode).toBe(200)
    const zero = await app.inject({ method: 'GET', url: `/pages/${P}/graph?depth=0`, headers: H2 })
    expect(zero.statusCode).toBe(200)
    // Four graph walks at roughly 15-25 ms per `view` check can exceed the 5 s default on a busy
    // machine, and this test is about clamping. Speed is not under test.
  }, 30_000)

  it('a share_link guest token is rejected', async () => {
    const res = await app.inject({ method: 'GET', url: '/pages/demo/graph?depth=2', headers: { host: 'dev.localhost', authorization: `Bearer ${guestTok}` } })
    expect(res.statusCode).toBeGreaterThanOrEqual(401)
    expect(res.statusCode).toBeLessThan(500)
    expect(res.statusCode).not.toBe(200)
  })
})
