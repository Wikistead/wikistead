// The space-scoped `commenter` grant, which lets one principal comment across a space. Tested against a
// real OpenFGA store to check what the model resolves to.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, check } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, setPagePrivate } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const OWNER = 'dev-user' //     space creator, so manager
const REVIEWER = 'cmt-reviewer' // gets the space-scoped comment grant, nothing else
const STRANGER = 'cmt-stranger' // no grant at all

let tenant: Tenant
let db: TenantDb
let spaceId: string
const ids: string[] = []

const mkPage = async (title: string, parentId?: string): Promise<string> => {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: OWNER, title, parentId })
  ids.push(p.id)
  return p.id
}
const publish = (pageId: string) =>
  publishPage(db, fgaClient, driver, { putObject: async () => {}, getObject: async () => Buffer.alloc(0) } as never, {
    pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}`,
  })
const canComment = (sub: string, pageId: string) => check(fgaClient, `user:${sub}`, 'comment', { type: 'page', id: pageId })
const canEdit = (sub: string, pageId: string) => check(fgaClient, `user:${sub}`, 'edit', { type: 'page', id: pageId })

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: OWNER, plan: tenant.plan, name: 'commenter-space' })).id
}, 60_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, driver, { pageId: id, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await pool.end()
  await adminPool.end()
}, 60_000)

describe('space#commenter', () => {
  it('lets a space commenter comment on pages but not edit them', async () => {
    const page = await mkPage('space-grant')
    await publish(page)
    expect(await canComment(REVIEWER, page), 'no grant yet').toBe(false)

    await writeTuples(fgaClient, [{ user: `user:${REVIEWER}`, relation: 'commenter', object: `space:${spaceId}` }])
    expect(await canComment(REVIEWER, page), 'the space grant reaches the page').toBe(true)
    expect(await canEdit(REVIEWER, page), 'comment does not imply edit').toBe(false)
    // the grantee can also open the space itself (else the tree is invisible)
    expect(await check(fgaClient, `user:${REVIEWER}`, 'view', { type: 'space', id: spaceId }), 'commenter can see the space').toBe(true)
  })

  it('does not grant comment on private pages', async () => {
    const page = await mkPage('private-cut')
    await publish(page)
    expect(await canComment(REVIEWER, page)).toBe(true) // inherited
    await setPagePrivate(db, fgaClient, driver, { pageId: page, tenantId: tenant.id, userId: OWNER })
    expect(await canComment(REVIEWER, page), 'private cuts space inheritance').toBe(false)
  })

  it('reaches published child pages but not drafts', async () => {
    const folder = await mkPage('folder')
    const child = await mkPage('child', folder)
    const draft = await mkPage('draft-child', folder)
    await publish(folder)
    await publish(child) // `draft` stays unpublished on purpose
    const CASCADE = 'cmt-cascade'
    await writeTuples(fgaClient, [{ user: `user:${CASCADE}`, relation: 'comment_direct', object: `page:${folder}` }])
    expect(await canComment(CASCADE, folder), 'the granted folder itself').toBe(true)
    expect(await canComment(CASCADE, child), 'a published child inherits the grant').toBe(true)
    expect(await canComment(CASCADE, draft), 'unpublished draft: no comment').toBe(false)
  })

  it('allows comment through direct or audience grants, and denies with none', async () => {
    const page = await mkPage('three-paths')
    await publish(page)
    // 1. nobody: closed
    expect(await canComment(STRANGER, page)).toBe(false)
    // 2. the audience toggle is `view_base AND comment_open`: it only opens commenting for people who can
    //    already view the page, so grant view first.
    await writeTuples(fgaClient, [{ user: `user:${STRANGER}`, relation: 'view_direct', object: `page:${page}` }])
    expect(await canComment(STRANGER, page), 'view alone is not comment').toBe(false)
    await writeTuples(fgaClient, [{ user: 'user:*', relation: 'comment_open', object: `space:${spaceId}` }])
    expect(await canComment(STRANGER, page), 'view + the audience toggle opens it').toBe(true)
    await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'comment_open', object: `space:${spaceId}` }])
    expect(await canComment(STRANGER, page), 'and closing it closes them again').toBe(false)
    await deleteTuples(fgaClient, [{ user: `user:${STRANGER}`, relation: 'view_direct', object: `page:${page}` }])
    // 3. Edit does not include comment. The editor role grants comment separately (see composite-grant).
    await writeTuples(fgaClient, [{ user: `user:${STRANGER}`, relation: 'edit_direct', object: `page:${page}` }])
    expect(await canComment(STRANGER, page), 'bare edit does not grant comment').toBe(false)
    await deleteTuples(fgaClient, [{ user: `user:${STRANGER}`, relation: 'edit_direct', object: `page:${page}` }])
    expect(await canComment(STRANGER, page), 'fail-closed once every path is gone').toBe(false)
  })

  it('does not give share links comment through the member grant', async () => {
    const page = await mkPage('guest-path')
    await publish(page)
    // the space grant accepts [user, group#member] only, so a share_link cannot be written there
    await expect(
      writeTuples(fgaClient, [{ user: 'share_link:probe-commenter', relation: 'commenter', object: `space:${spaceId}` }]),
    ).rejects.toBeTruthy()
    // guests still get comment through the audience toggle on view links
    await writeTuples(fgaClient, [{ user: 'share_link:*', relation: 'comment_open', object: `space:${spaceId}` }])
    expect(await check(fgaClient, 'share_link:probe-commenter', 'comment', { type: 'page', id: page }), 'no view grant yet').toBe(false)
    await writeTuples(fgaClient, [{ user: 'share_link:probe-commenter', relation: 'view_direct', object: `page:${page}` }])
    expect(await check(fgaClient, 'share_link:probe-commenter', 'comment', { type: 'page', id: page }), 'view link + audience = comment').toBe(true)
    await deleteTuples(fgaClient, [
      { user: 'share_link:*', relation: 'comment_open', object: `space:${spaceId}` },
      { user: 'share_link:probe-commenter', relation: 'view_direct', object: `page:${page}` },
    ])
  })

  it('denies inherited comment on a trashed page', async () => {
    const page = await mkPage('trash-path')
    await publish(page)
    expect(await canComment(REVIEWER, page)).toBe(true)
    await writeTuples(fgaClient, [
      { user: 'user:*', relation: 'trashed', object: `page:${page}` },
      { user: 'share_link:*', relation: 'trashed', object: `page:${page}` },
    ])
    expect(await canComment(REVIEWER, page), 'trashed pages deny comment').toBe(false)
    await deleteTuples(fgaClient, [
      { user: 'user:*', relation: 'trashed', object: `page:${page}` },
      { user: 'share_link:*', relation: 'trashed', object: `page:${page}` },
    ])
  })

  it('works for a group grantee', async () => {
    const page = await mkPage('group-path')
    await publish(page)
    // Unique per run: FGA rejects duplicate tuples, so a reused id (or a run that died before cleanup)
    // would fail for environmental reasons.
    const GRP = `grpcommenter-${Date.now().toString(36)}`
    const MEMBER = `cmt-group-member-${Date.now().toString(36)}`
    await writeTuples(fgaClient, [
      { user: `user:${MEMBER}`, relation: 'member', object: `group:${GRP}` },
      { user: `group:${GRP}#member`, relation: 'commenter', object: `space:${spaceId}` },
    ])
    expect(await canComment(MEMBER, page), 'the group grant reaches its members').toBe(true)
    await deleteTuples(fgaClient, [
      { user: `group:${GRP}#member`, relation: 'commenter', object: `space:${spaceId}` },
      { user: `user:${MEMBER}`, relation: 'member', object: `group:${GRP}` },
    ])
  })

  it('denies comment to restricted principals in the model', async () => {
    // `restricted` removes every comment path below manage/moderate, so the model and the route agree.
    // (comment-independence covers the bypass and the audience path.)
    const page = await mkPage('restricted-path')
    await publish(page)
    expect(await canComment(REVIEWER, page)).toBe(true)
    await writeTuples(fgaClient, [
      { user: `user:${REVIEWER}`, relation: 'restricted', object: `page:${page}` },
    ])
    expect(await check(fgaClient, `user:${REVIEWER}`, 'view', { type: 'page', id: page }), 'restricted should deny view').toBe(false)
    expect(await canComment(REVIEWER, page), 'the model itself denies comment').toBe(false)
    await deleteTuples(fgaClient, [{ user: `user:${REVIEWER}`, relation: 'restricted', object: `page:${page}` }])
  })

  it('does not reach pages in another space', async () => {
    const other = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: OWNER, plan: tenant.plan, name: 'commenter-space-other' })).id
    const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: other, userId: OWNER, title: 'elsewhere' })
    ids.push(p.id)
    await publish(p.id)
    expect(await canComment(REVIEWER, p.id), 'a grant in one space stays there').toBe(false)
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: other, userId: OWNER }).catch(() => {})
  })
})
