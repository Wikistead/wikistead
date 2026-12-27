// page-parents:repair compares `page#parent` with `pages.parent_id`. fga:resync rebuilds the tuples in a
// store that lost them.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { resolve } from 'node:path'
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'
import { fgaClient, check, writeTuples, deleteTuples, readObjectTuples, deleteObjectTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createPage, setPagePrivate } from '../routes/pages.js'
import { createSpace } from '../routes/spaces.js'
import { repairPageParents, REPAIRED_CLASSES } from '../scripts/page-parents-repair.js'
import { finalDsl, writeModel } from '../scripts/migrate-editor.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const SPACE_MEMBER = 'pprepair-space-member'
const FOLDER_MEMBER = 'pprepair-folder-member'
let A: PrivateTenant
let db: TenantDb
let spaceId: string

const parentTuple = (child: string, parent: string) => ({ user: `page:${parent}`, relation: 'parent', object: `page:${child}` })
const parentsOf = async (id: string) =>
  (await readObjectTuples(fgaClient, `page:${id}`)).filter((t) => t.relation === 'parent').map((t) => t.user.slice(5)).sort()
const tuplesOf = async (ids: string[]) =>
  (await Promise.all(ids.map((id) => readObjectTuples(fgaClient, `page:${id}`)))).flat().map((t) => `${t.user}|${t.relation}|${t.object}`).sort()
const views = (sub: string, id: string) => check(fgaClient, sub, 'view', { type: 'page', id })
async function mk(title: string, parentId?: string): Promise<string> {
  const { id } = await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title, parentId })
  await admin`UPDATE pages SET published_md = 'x', published_at = now() WHERE id = ${id}`
  await writeTuples(fgaClient, [
    { user: `space:${spaceId}`, relation: 'space', object: `page:${id}` },
    { user: 'user:*', relation: 'published', object: `page:${id}` },
    { user: 'share_link:*', relation: 'published', object: `page:${id}` },
  ])
  return id
}

beforeAll(async () => {
  A = await privateTenant(admin, 'tpprepair')
  await seatMembers(admin, A.id, [SPACE_MEMBER, FOLDER_MEMBER])
  db = await acquireTenantDb({ id: A.id, slug: A.id, plan: 'business', isolation: 'logical', seatQuantity: null } as Tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name: 'parents repair' })).id
  await writeTuples(fgaClient, [{ user: `user:${SPACE_MEMBER}`, relation: 'viewer', object: `space:${spaceId}` }])
}, 60_000)

afterAll(async () => {
  for (const { id } of await admin<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${A.id}`) await deleteObjectTuples(fgaClient, `page:${id}`)
  await deleteObjectTuples(fgaClient, `space:${spaceId}`)
  await unseatMembers(admin, A.id, [SPACE_MEMBER, FOLDER_MEMBER])
  await db.release()
  await A.dispose()
  await admin.end(); await pool.end()
}, 60_000)

describe('page-parents:repair', () => {
  it('reports every class, repairs three on --apply, and finds none of those on the second run', async () => {
    const closed = await mk('Private folder')
    await setPagePrivate(db, fgaClient, driver, { pageId: closed, tenantId: A.id, userId: 'dev-user', plan: 'business' })
    await writeTuples(fgaClient, [{ user: `user:${FOLDER_MEMBER}`, relation: 'view_direct', object: `page:${closed}` }])
    const open = await mk('Open folder')

    const fromClosed = await mk('Restored from the private folder')
    await writeTuples(fgaClient, [parentTuple(fromClosed, closed)])
    const fromOpen = await mk('Restored from the open folder', closed) // a second parent on top of the right one
    await writeTuples(fgaClient, [parentTuple(fromOpen, open)])
    const lost = await mk('Lost its parent', closed)
    await deleteTuples(fgaClient, [parentTuple(lost, closed)])
    await writeTuples(fgaClient, [{ user: 'user:*', relation: 'view_base', object: `page:${lost}` }])
    const orphan = await mk('Parent purged')
    await writeTuples(fgaClient, [parentTuple(orphan, 'pprepair-purged')])
    const both = await mk('One parent purged, one stale')
    await writeTuples(fgaClient, [parentTuple(both, 'pprepair-purged'), parentTuple(both, open)])
    const all = [closed, open, fromClosed, fromOpen, lost, orphan, both]
    const sorted = (r: Awaited<ReturnType<typeof repairPageParents>>) => Object.fromEntries(Object.entries(r.found).map(([c, ids]) => [c, [...ids].sort()]))

    const expected = {
      staleParentPrivate: [fromClosed], staleParent: [fromOpen, both].sort(), missingParent: [lost], publicInsidePrivate: [lost], parentGone: [orphan, both].sort(),
    }
    const before = await tuplesOf(all)
    const dry = await repairPageParents(fgaClient, { apply: false, tenantIds: [A.id] })
    expect(dry).toMatchObject({ workspaces: 1, pages: all.length })
    expect(sorted(dry)).toEqual(expected)
    expect(await tuplesOf(all)).toEqual(before)
    expect(await admin`SELECT 1 FROM role_assignments WHERE tenant_id = ${A.id} AND resource_id = ${fromClosed}`).toHaveLength(0)

    expect(sorted(await repairPageParents(fgaClient, { apply: true, tenantIds: [A.id] }))).toEqual(expected)
    expect(await parentsOf(fromClosed)).toEqual([])
    expect(await views(`user:${SPACE_MEMBER}`, fromClosed)).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, fromClosed)).toBe(true)
    expect(await parentsOf(fromOpen)).toEqual([closed])
    expect(await parentsOf(lost)).toEqual([closed])
    expect(await views(`user:${SPACE_MEMBER}`, fromOpen)).toBe(false)
    // Reported only: still public, still pointing at the missing page.
    expect(await views('user:anonymous', lost)).toBe(true)
    expect(await parentsOf(orphan)).toEqual(['pprepair-purged'])
    expect(await parentsOf(both), 'only the stale one is removed').toEqual(['pprepair-purged'])

    const settled = await tuplesOf(all)
    const second = await repairPageParents(fgaClient, { apply: true, tenantIds: [A.id] })
    for (const c of REPAIRED_CLASSES) expect(second.found[c], c).toEqual([])
    expect(second.found.publicInsidePrivate).toEqual([lost])
    expect([...second.found.parentGone].sort()).toEqual([orphan, both].sort())
    expect(await tuplesOf(all)).toEqual(settled)
  }, 60_000)

  it('treats zero pages as a broken read', async () => {
    await expect(repairPageParents(fgaClient, { apply: false, tenantIds: [] })).rejects.toThrow(/zero pages/)
  })
})

describe('fga:resync', () => {
  it('rebuilds page#parent in an empty store', async () => {
    const folder = await mk('Resync folder')
    const child = await mk('Resync child', folder)
    const apiUrl = process.env.OPENFGA_API_URL!
    const { id: storeId } = await new OpenFgaClient({ apiUrl }).createStore({ name: 'page-parents-resync' })
    const fresh = new OpenFgaClient({ apiUrl, storeId: storeId! })
    try {
      await writeModel(fresh, finalDsl())
      const server = resolve(import.meta.dirname, '..', '..')
      const env = { ...process.env, OPENFGA_STORE_ID: storeId!, DATABASE_ADMIN_URL: process.env.DATABASE_ADMIN_URL! }
      delete (env as Record<string, string | undefined>).OPENFGA_MODEL_ID
      // Rejects, with the script's stderr in the message, on a non-zero exit or the timeout.
      await promisify(execFile)(
        process.execPath, ['--import', 'tsx', resolve(server, '..', '..', 'infra', 'openfga', 'resync.ts')],
        { env, cwd: server, timeout: 110_000, killSignal: 'SIGKILL' },
      )
      const parents = (await readObjectTuples(fresh, `page:${child}`)).filter((t) => t.relation === 'parent')
      expect(parents.map((t) => t.user)).toEqual([`page:${folder}`])
    } finally {
      await fresh.deleteStore().catch(() => {})
    }
  }, 120_000)
})

describe('the scripts on a deployment that names no store', () => {
  it.each(['page-parents-repair', 'connection-report', 'orphan-tuple-count'])('%s looks the store up', async (name) => {
    const server = resolve(import.meta.dirname, '..', '..')
    const env: Record<string, string | undefined> = { ...process.env }
    delete env.OPENFGA_STORE_ID
    delete env.OPENFGA_MODEL_ID
    const out = await promisify(execFile)(
      process.execPath, ['--import', 'tsx', resolve(server, 'src', 'scripts', `${name}.ts`)],
      { env, cwd: server, timeout: 110_000, killSignal: 'SIGKILL' },
    ).then((r) => r.stdout, (e: { stdout: string; stderr: string }) => e.stdout + e.stderr)
    // A suite running beside this one may have made a second store of the same name, which is refused.
    expect(out).toMatch(/openfga-resolve: store=\S+ \(found\)|more than one store is named/)
  }, 120_000)
})
