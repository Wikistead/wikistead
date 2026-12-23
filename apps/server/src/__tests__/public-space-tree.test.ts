import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
let pt: PrivateTenant, db: TenantDb, app: FastifyInstance
let H: { host: string }
let pubSpace: string, otherSpace: string
let pub: string, child: string, unpub: string, nonpub: string, priv: string

// Pages are shaped with direct tuples and SQL: published_at plus page#space in a space with a
// space#viewer@user:* grant.
async function publish(id: string) { await admin`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${id}` }

beforeAll(async () => {
  // A private tenant, so this file does not share `tenant_dev`'s single tenant_settings row with others.
  pt = await privateTenant(admin, 'tpubspacetree')
  H = { host: `${pt.slug}.localhost` }
  db = await acquireTenantDb(asTenant(pt.id))
  // The tenant-level switch must be on for the public surface (default off).
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, true) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = true`
  pubSpace = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'pub-space-tree' })).id
  otherSpace = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'nonpub-space-tree' })).id
  const mk = async (space: string, parent: string | null, title: string) => (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId: space, userId: 'dev-user', title, parentId: parent })).id
  pub = await mk(pubSpace, null, 'Public Root')
  child = await mk(pubSpace, pub, 'Public Child')
  unpub = await mk(pubSpace, null, 'Public but Unpublished')
  nonpub = await mk(pubSpace, null, 'Not Public')
  priv = await mk(pubSpace, null, 'Private')
  await publish(pub); await publish(child); await publish(nonpub); await publish(priv) // unpub stays a draft
  // Make pubSpace a public space (anonymous viewer) + page#space so pages inherit anon view.
  await writeTuples(fgaClient, [
    { user: 'user:*', relation: 'viewer', object: `space:${pubSpace}` },
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${pub}` },
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${child}` },
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${unpub}` }, // unpublished, so hidden anyway
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${priv}` },
    // nonpub: no page#space, so not anon-viewable even in a public space.
    // priv: private markers cut space-viewer inheritance.
    { user: 'user:*', relation: 'private', object: `page:${priv}` },
    { user: 'share_link:*', relation: 'private', object: `page:${priv}` },
  ])
  app = await buildApp(); await app.ready()
}, 60_000)

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, [
    { user: 'user:*', relation: 'viewer', object: `space:${pubSpace}` },
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${pub}` },
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${child}` },
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${unpub}` },
    { user: `space:${pubSpace}`, relation: 'space', object: `page:${priv}` },
    { user: 'user:*', relation: 'private', object: `page:${priv}` },
    { user: 'share_link:*', relation: 'private', object: `page:${priv}` },
  ]).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId: pubSpace, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId: otherSpace, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await db.release(); await pool.end(); await admin.end()
}, 60_000)

const flatIds = (tree: { id: string; children: unknown[] }[]): string[] =>
  tree.flatMap((n) => [n.id, ...flatIds((n.children as { id: string; children: unknown[] }[]) ?? [])])

describe('space-level public tree', () => {
  it('lists the public root and child and omits unpublished, non-public and private pages', async () => {
    const res = await app.inject({ method: 'GET', url: `/public/spaces/${pubSpace}/pages`, headers: H })
    expect(res.statusCode).toBe(200)
    // The route returns { home, tree } (the home page rides beside the tree).
    const body = res.json() as { home: unknown; tree: { id: string; children: unknown[] }[] }
    const ids = flatIds(body.tree)
    expect(ids).toContain(pub)
    expect(ids).toContain(child)     // public subtree traversed
    expect(ids).not.toContain(unpub) // unpublished
    expect(ids).not.toContain(nonpub) // no page#space
    expect(ids).not.toContain(priv)  // private
  })

  it('a non-public space is a uniform 404', async () => {
    const res = await app.inject({ method: 'GET', url: `/public/spaces/${otherSpace}/pages`, headers: H })
    expect(res.statusCode).toBe(404)
  })
})
