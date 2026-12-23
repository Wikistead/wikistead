import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const KEEP = 200 // must match migration 027
let tenantId: string
let pageId: string

beforeAll(async () => {
  ;({ tenantId } = await provisionTenant(fgaClient, { slug: `prune-${Date.now().toString(36)}`, admin: { sub: 'prune-owner' } }))
  const [{ id: spaceId }] = await admin<[{ id: string }]>`
    INSERT INTO spaces (tenant_id, name) VALUES (${tenantId}, 'prune-space') RETURNING id`
  ;[{ id: pageId }] = await admin<[{ id: string }]>`
    INSERT INTO pages (tenant_id, space_id, title) VALUES (${tenantId}, ${spaceId}, 'P') RETURNING id`
})

afterAll(async () => {
  await admin`DELETE FROM revisions WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM pages WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
})

describe('revision pruning', () => {
  it(`keeps only the newest ${KEEP} revisions`, async () => {
    const extra = 5
    const ydoc = Buffer.from([1, 2, 3])
    // Strictly increasing created_at. Each insert fires the trigger.
    for (let i = 0; i < KEEP + extra; i++) {
      await admin`
        INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_at)
        VALUES (${tenantId}, ${pageId}, ${ydoc}, ${'r' + i}, now() + (${i} || ' seconds')::interval)`
    }
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${pageId}`
    expect(n).toBe(KEEP) // capped at KEEP

    // The oldest `extra` (r0..r4) are gone and the newest survive (r{KEEP+extra-1} present).
    const titles = (await admin<{ title: string }[]>`SELECT title FROM revisions WHERE page_id = ${pageId}`).map((r) => r.title)
    expect(titles).not.toContain('r0')
    expect(titles).not.toContain('r' + (extra - 1)) // r4
    expect(titles).toContain('r' + (KEEP + extra - 1)) // newest kept
  })

  it('does not touch the revisions of another page', async () => {
    const [{ id: other }] = await admin<[{ id: string }]>`
      INSERT INTO pages (tenant_id, space_id, title)
      SELECT ${tenantId}, space_id, 'Other' FROM pages WHERE id = ${pageId} RETURNING id`
    await admin`INSERT INTO revisions (tenant_id, page_id, ydoc, title) VALUES (${tenantId}, ${other}, ${Buffer.from([9])}, 'solo')`
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${other}`
    expect(n).toBe(1) // unaffected by the other page hitting the cap
  })

  // The trigger is SECURITY INVOKER, so publish and restore need DELETE on the app role. Inserting as
  // superuser would not catch a missing grant.
  it('prunes under the app role with tenant RLS', async () => {
    const [{ id: appPage }] = await admin<[{ id: string }]>`
      INSERT INTO pages (tenant_id, space_id, title)
      SELECT ${tenantId}, space_id, 'AppRole' FROM pages WHERE id = ${pageId} RETURNING id`
    const extra = 3
    const ydoc = Buffer.from([1, 2, 3])
    // Insert through the app pool with the tenant RLS context, like publish and restore.
    await pool.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`
      for (let i = 0; i < KEEP + extra; i++) {
        await tx`
          INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_at)
          VALUES (${tenantId}, ${appPage}, ${ydoc}, ${'a' + i}, now() + (${i} || ' seconds')::interval)`
      }
    })
    // A missing DELETE grant would have raised above.
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${appPage}`
    expect(n).toBe(KEEP)
  })
})
