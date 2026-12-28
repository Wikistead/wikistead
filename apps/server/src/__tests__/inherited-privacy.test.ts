// A page inside a private folder is private. Restoring it, moving it, publishing it to the web or purging
// the folder must not undo that by accident, and `page#parent` must equal `pages.parent_id` afterwards.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { fgaClient, check, writeTuples, readObjectTuples, deleteObjectTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import {
  createPage, getPage, isPagePrivate, movePage, permanentlyDeletePage, restorePage, setPagePrivate, setPagePublic, trashPage,
} from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const SPACE_MEMBER = 'inhpriv-space-member'
const FOLDER_MEMBER = 'inhpriv-folder-member'
const GROUP_MEMBER = 'inhpriv-group-member'
const GROUP = 'group:inhpriv_team'
const LINK = 'share_link:inhpriv-folder-link'

let A: PrivateTenant
let db: TenantDb
let spaceId: string
let otherSpaceId: string

const P = (id: string) => ({ type: 'page' as const, id })
const views = (user: string, id: string) =>
  check(fgaClient, user, 'view', P(id), user.startsWith('share_link:') ? { current_time: new Date().toISOString() } : undefined)
const parentsOf = async (id: string) =>
  (await readObjectTuples(fgaClient, `page:${id}`)).filter((t) => t.relation === 'parent').map((t) => t.user.slice(5)).sort()
const rowOf = async (id: string) =>
  (await admin<{ parent_id: string | null; space_id: string; deleted_root_id: string | null }[]>`
    SELECT parent_id, space_id, deleted_root_id FROM pages WHERE id = ${id}`)[0]
const hasTuple = async (id: string, relation: string, user: string) =>
  (await readObjectTuples(fgaClient, `page:${id}`)).some((t) => t.relation === relation && t.user === user)
const parentTuple = (child: string, parent: string) => ({ user: `page:${parent}`, relation: 'parent', object: `page:${child}` })
const publicGrant = (id: string) => ({ user: 'user:*', relation: 'view_base', object: `page:${id}` })

async function mk(title: string, parentId?: string, opts: { draft?: boolean; space?: string } = {}): Promise<string> {
  const space = opts.space ?? spaceId
  const { id } = await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId: space, userId: 'dev-user', title, parentId })
  if (!opts.draft) {
    await admin`UPDATE pages SET published_md = 'x', published_at = now() WHERE id = ${id}`
    await writeTuples(fgaClient, [
      { user: `space:${space}`, relation: 'space', object: `page:${id}` },
      { user: 'user:*', relation: 'published', object: `page:${id}` },
      { user: 'share_link:*', relation: 'published', object: `page:${id}` },
    ])
  }
  return id
}
const act = (pageId: string) => ({ pageId, userId: 'dev-user' })
const privatize = (id: string) => setPagePrivate(db, fgaClient, driver, { ...act(id), tenantId: A.id, plan: 'business' })
const publish = (id: string, fga: OpenFgaClient = fgaClient) => setPagePublic(db, fga, driver, { ...act(id), tenantId: A.id, plan: 'business' })

/** A private folder that a member, a group and a share link can open. */
async function privateFolder(title: string): Promise<string> {
  const id = await mk(title)
  await privatize(id)
  await writeTuples(fgaClient, [
    { user: `user:${FOLDER_MEMBER}`, relation: 'view_direct', object: `page:${id}` },
    { user: `${GROUP}#member`, relation: 'edit_direct', object: `page:${id}` },
    { user: LINK, relation: 'view_direct', object: `page:${id}` },
  ])
  return id
}

type Tuple = { user: string; relation: string; object: string }
type Write = { writes?: Tuple[]; deletes?: Tuple[] }
/** The store with a hook before each write. */
function hooked(before: (body: Write) => Promise<void>): OpenFgaClient {
  return new Proxy(fgaClient, {
    get(target, prop) {
      if (prop === 'write') {
        return async (body: Write, ...rest: unknown[]) => {
          await before(body)
          return (target.write as (...a: unknown[]) => unknown).call(target, body, ...rest)
        }
      }
      const v = Reflect.get(target, prop, target) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  }) as OpenFgaClient
}
function failingOnce(matches: (body: Write) => boolean): OpenFgaClient {
  let failed = false
  return hooked(async (body) => {
    if (!failed && matches(body)) { failed = true; throw new Error('store unavailable') }
  })
}
const touches = (relation: string, side: 'writes' | 'deletes') => (b: Write) => (b[side] ?? []).some((t) => t.relation === relation)

beforeAll(async () => {
  A = await privateTenant(admin, 'tinhpriv')
  await seatMembers(admin, A.id, [SPACE_MEMBER, FOLDER_MEMBER, GROUP_MEMBER])
  db = await acquireTenantDb({ id: A.id, slug: A.id, plan: 'business', isolation: 'logical', seatQuantity: null } as Tenant)
  await admin`INSERT INTO tenant_settings (tenant_id, delete_mode) VALUES (${A.id}, 'both') ON CONFLICT (tenant_id) DO UPDATE SET delete_mode = 'both'`
  const space = (name: string) => createSpace(db, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name })
  spaceId = (await space('inherited privacy')).id
  otherSpaceId = (await space('inherited privacy, other')).id
  await writeTuples(fgaClient, [
    { user: `user:${SPACE_MEMBER}`, relation: 'viewer', object: `space:${spaceId}` },
    { user: `user:${SPACE_MEMBER}`, relation: 'viewer', object: `space:${otherSpaceId}` },
  ])
  await writeTuples(fgaClient, [{ user: `user:${GROUP_MEMBER}`, relation: 'member', object: GROUP }]).catch(() => {})
}, 60_000)

afterAll(async () => {
  for (const { id } of await admin<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${A.id}`) await deleteObjectTuples(fgaClient, `page:${id}`)
  for (const { id } of await admin<{ id: string }[]>`SELECT id FROM spaces WHERE tenant_id = ${A.id}`) await deleteObjectTuples(fgaClient, `space:${id}`)
  await deleteObjectTuples(fgaClient, GROUP)
  await unseatMembers(admin, A.id, [SPACE_MEMBER, FOLDER_MEMBER, GROUP_MEMBER])
  await db.release()
  await A.dispose()
  await admin.end(); await pool.end()
}, 60_000)

describe('restoring out of a folder that is in the trash', () => {
  it('keeps a private folder\'s privacy and its people, before and after the folder is purged', async () => {
    const folder = await privateFolder('F')
    const child = await mk('C', folder)
    const grandchild = await mk('G', child)
    await writeTuples(fgaClient, [publicGrant(grandchild)])
    await trashPage(db, fgaClient, driver, act(child))
    await trashPage(db, fgaClient, driver, act(folder))
    expect(await restorePage(db, fgaClient, driver, act(child))).toEqual({ reparented: true })

    const expectClosed = async () => {
      for (const id of [child, grandchild]) {
        expect(await views(`user:${SPACE_MEMBER}`, id)).toBe(false)
        expect(await views('user:anonymous', id)).toBe(false)
        expect(await views(LINK, id)).toBe(false)
        expect(await views(`user:${FOLDER_MEMBER}`, id)).toBe(true)
        expect(await views(`user:${GROUP_MEMBER}`, id)).toBe(true)
        expect(await check(fgaClient, `user:${GROUP_MEMBER}`, 'edit', P(id))).toBe(true)
        expect(await check(fgaClient, `user:${FOLDER_MEMBER}`, 'edit', P(id))).toBe(false)
      }
    }
    expect(await parentsOf(child)).toEqual([])
    await expectClosed()
    await permanentlyDeletePage(db, fgaClient, driver, act(folder))
    await expectClosed()

    // The copied grants are assignments, so a manager can see and remove them.
    const rows = await admin<{ principal: string; builtin_capability: string }[]>`
      SELECT principal, builtin_capability FROM role_assignments WHERE resource_id = ${child} AND principal <> 'user:dev-user' ORDER BY principal`
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { principal: `${GROUP}#member`, builtin_capability: 'edit' },
      { principal: `user:${FOLDER_MEMBER}`, builtin_capability: 'view' },
    ])
    expect(await admin`SELECT 1 FROM role_assignments WHERE resource_id = ${grandchild}`).toHaveLength(0)
    expect(await isPagePrivate(db, fgaClient, act(child))).toEqual({ private: true, privateInherited: false })
  }, 60_000)

  it('does not show a restored draft to the folder\'s people, only the published pages under it', async () => {
    const folder = await privateFolder('F2')
    const draft = await mk('Draft', folder, { draft: true })
    const under = await mk('Published under a draft', draft)
    await trashPage(db, fgaClient, driver, act(draft))
    await trashPage(db, fgaClient, driver, act(folder))
    await restorePage(db, fgaClient, driver, act(draft))
    expect(await views(`user:${FOLDER_MEMBER}`, draft)).toBe(false)
    expect(await views(`user:${GROUP_MEMBER}`, draft)).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, under)).toBe(true)
    expect(await views(`user:${SPACE_MEMBER}`, under)).toBe(false)
  }, 60_000)

  it.each([
    ['the privacy marker', touches('private', 'writes')],
    ['a copied grant', touches('view_direct', 'writes')],
    ['the detach', touches('parent', 'deletes')],
    ['the trash markers', touches('trashed', 'deletes')],
  ])('stays in the trash when %s cannot be written, and a retry finishes it', async (_what, matches) => {
    const folder = await privateFolder('F3')
    const child = await mk('C3', folder)
    await trashPage(db, fgaClient, driver, act(child))
    await trashPage(db, fgaClient, driver, act(folder))
    await expect(restorePage(db, failingOnce(matches), driver, act(child))).rejects.toThrow()
    expect(await rowOf(child)).toMatchObject({ deleted_root_id: child, parent_id: folder })
    expect(await views(`user:${SPACE_MEMBER}`, child)).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, child)).toBe(false)
    await restorePage(db, fgaClient, driver, act(child))
    expect(await rowOf(child)).toMatchObject({ deleted_root_id: null, parent_id: null })
    expect(await parentsOf(child)).toEqual([])
    expect(await views(`user:${SPACE_MEMBER}`, child)).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, child)).toBe(true)
  }, 60_000)

  it('drops an ordinary folder\'s grants and parent', async () => {
    const folder = await mk('Open folder')
    await writeTuples(fgaClient, [{ user: `user:${FOLDER_MEMBER}`, relation: 'edit_direct', object: `page:${folder}` }])
    const child = await mk('In the open folder', folder)
    await trashPage(db, fgaClient, driver, act(child))
    await trashPage(db, fgaClient, driver, act(folder))
    await restorePage(db, fgaClient, driver, act(child))
    expect(await parentsOf(child)).toEqual([])
    expect(await hasTuple(child, 'private', 'user:*')).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, child)).toBe(false)
    expect(await views(`user:${SPACE_MEMBER}`, child)).toBe(true)
  }, 60_000)

  it('leaves the parent alone when the folder is live', async () => {
    const folder = await privateFolder('F4')
    const child = await mk('C4', folder)
    await trashPage(db, fgaClient, driver, act(child))
    expect(await restorePage(db, fgaClient, driver, act(child))).toEqual({ reparented: false })
    expect(await parentsOf(child)).toEqual([folder])
    expect(await hasTuple(child, 'private', 'user:*')).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, child)).toBe(true)
  }, 60_000)
})

describe('publishing to the web inside a private folder', () => {
  it('is refused at any depth, and the read routes say the privacy is inherited', async () => {
    const folder = await privateFolder('F5')
    const child = await mk('C5', folder)
    const grandchild = await mk('G5', child)
    for (const id of [child, grandchild]) {
      await expect(publish(id)).rejects.toMatchObject({ statusCode: 409 })
      expect(await hasTuple(id, 'view_base', 'user:*')).toBe(false)
      expect(await isPagePrivate(db, fgaClient, act(id))).toEqual({ private: false, privateInherited: true })
      expect(await getPage(db, fgaClient, act(id))).toMatchObject({ private: false, privateInherited: true })
    }
    expect(await getPage(db, fgaClient, act(folder))).toMatchObject({ private: true, privateInherited: false })
  }, 60_000)

  it('is refused when the folder becomes private during the request', async () => {
    const folder = await mk('F6')
    const child = await mk('C6', folder)
    // The folder turns private just before the grant is written, after the first check passed.
    const racing = hooked(async (body) => { if (touches('view_base', 'writes')(body)) await privatize(folder) })
    await expect(publish(child, racing)).rejects.toMatchObject({ statusCode: 409 })
    expect(await hasTuple(child, 'view_base', 'user:*')).toBe(false)
    expect(await views('user:anonymous', child)).toBe(false)
  }, 60_000)

  it('still works in an ordinary folder', async () => {
    const child = await mk('C7', await mk('F7'))
    await publish(child)
    expect(await views('user:anonymous', child)).toBe(true)
  }, 60_000)
})

describe('moving', () => {
  it('leaves the row alone when the permission write fails', async () => {
    const from = await privateFolder('From')
    const child = await mk('Mover', from)
    await expect(movePage(db, failingOnce(touches('parent', 'deletes')), driver, { ...act(child), parentId: null, afterId: null })).rejects.toThrow()
    expect((await rowOf(child))!.parent_id).toBe(from)
    expect(await parentsOf(child)).toEqual([from])
    await movePage(db, fgaClient, driver, { ...act(child), parentId: null, afterId: null })
    expect(await parentsOf(child)).toEqual([])
  }, 60_000)

  it('repairs a half-finished move when it is repeated', async () => {
    const a = await mk('A'); const b = await mk('B')
    const child = await mk('Half moved', a)
    await admin`UPDATE pages SET parent_id = ${b} WHERE id = ${child}` // the row moved, the tuple did not
    await movePage(db, fgaClient, driver, { ...act(child), parentId: b, afterId: null })
    expect(await parentsOf(child)).toEqual([b])
  }, 60_000)

  it('removes a public grant that an earlier move into a private folder left behind', async () => {
    const folder = await privateFolder('Into')
    const child = await mk('Left public', folder)
    await writeTuples(fgaClient, [publicGrant(child)])
    expect(await views('user:anonymous', child)).toBe(true)
    await movePage(db, fgaClient, driver, { ...act(child), parentId: folder, afterId: null })
    expect(await views('user:anonymous', child)).toBe(false)
  }, 60_000)

  it('leaves one parent, equal to the row, after concurrent moves', async () => {
    const targets = [await mk('T1'), await mk('T2'), await mk('T3')]
    const child = await mk('Contended', await mk('T0'))
    const r = await Promise.allSettled(targets.map((parentId) => movePage(db, fgaClient, driver, { ...act(child), parentId, afterId: null })))
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(3)
    expect(await parentsOf(child)).toEqual([(await rowOf(child))!.parent_id])
  }, 60_000)

  it('a reorder that overlaps a move does not put the page back', async () => {
    const a = await mk('Before'); const b = await mk('After')
    const child = await mk('Reordered', a)
    // The reorder has read the page when the move lands.
    let moved = false
    const during = new Proxy(fgaClient, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown
        if (typeof v !== 'function') return v
        return async (...args: unknown[]) => {
          if (prop === 'check' && !moved) { moved = true; await movePage(db, fgaClient, driver, { ...act(child), parentId: b, afterId: null }) }
          return (v as (...a: unknown[]) => unknown).apply(target, args)
        }
      },
    }) as OpenFgaClient
    await movePage(db, during, driver, { ...act(child), afterId: null })
    expect(moved).toBe(true)
    expect((await rowOf(child))!.parent_id).toBe(b)
    expect(await parentsOf(child)).toEqual([b])
  }, 60_000)

  it('a retry of a cross-space move that stopped between two writes puts the page in the new space', async () => {
    const child = await mk('Crossing')
    await expect(movePage(db, failingOnce(touches('space', 'writes')), driver, { ...act(child), spaceId: otherSpaceId })).rejects.toThrow()
    expect((await rowOf(child))!.space_id).toBe(spaceId)
    expect(await views(`user:${SPACE_MEMBER}`, child)).toBe(false) // in no space
    await movePage(db, fgaClient, driver, { ...act(child), spaceId: otherSpaceId })
    expect(await views(`user:${SPACE_MEMBER}`, child)).toBe(true)
  }, 60_000)
})

describe('purging under a page that still points into the purged folder', () => {
  // The state an older restore left: the row is at the root, the tuple still names the folder.
  async function stray(space?: string): Promise<{ folder: string; page: string }> {
    const folder = await privateFolder('Old folder')
    const page = await mk('Stray', undefined, space ? { space } : {})
    await writeTuples(fgaClient, [parentTuple(page, folder)])
    expect(await views(`user:${SPACE_MEMBER}`, page)).toBe(false)
    return { folder, page }
  }

  it('settles the page before the folder goes', async () => {
    const { folder, page } = await stray()
    await permanentlyDeletePage(db, fgaClient, driver, act(folder))
    expect(await rowOf(folder)).toBeUndefined()
    expect(await parentsOf(page)).toEqual([])
    expect(await views(`user:${SPACE_MEMBER}`, page)).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, page)).toBe(true)
  }, 60_000)

  it('deletes nothing when the page cannot be settled', async () => {
    const { folder, page } = await stray()
    await expect(permanentlyDeletePage(db, failingOnce(touches('private', 'writes')), driver, act(folder))).rejects.toThrow()
    expect(await rowOf(folder)).toBeDefined()
    expect(await hasTuple(folder, 'private', 'user:*')).toBe(true)
    expect(await views(`user:${SPACE_MEMBER}`, page)).toBe(false)
  }, 60_000)

  // Last: it deletes the space the other cases use.
  it('does the same for a whole space', async () => {
    const { page } = await stray(otherSpaceId)
    await deleteSpace(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user' })
    expect(await rowOf(page)).toBeDefined()
    expect(await parentsOf(page)).toEqual([])
    expect(await views(`user:${SPACE_MEMBER}`, page)).toBe(false)
    expect(await views(`user:${FOLDER_MEMBER}`, page)).toBe(true)
  }, 60_000)
})
