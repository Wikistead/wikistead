import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { deleteWatch, isWatching } from '../routes/notifications.js'
import { updateAccountSettings, getAccountSettings } from '../routes/account.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const EDITOR = 'autowatch-editor'
const ydoc = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))

let app: FastifyInstance
let db: TenantDb
let spaceId: string
const ids: string[] = []

async function mk(title: string, userId = 'dev-user'): Promise<string> {
  const id = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId, title })).id
  ids.push(id)
  return id
}
async function publishAs(id: string, sub: string, body: string): Promise<void> {
  await admin`UPDATE pages SET ydoc = ${ydoc(body)} WHERE id = ${id}`
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: `user:${sub}`, createdBy: `user:${sub}` })
}
const watching = async (sub: string, id: string) => (await isWatching(db, { memberSub: sub, resourceType: 'page', resourceId: id })).watching

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: 'autowatch' })).id
  await writeTuples(fgaClient, [{ user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceId}` }])
}, 60_000)

afterAll(async () => {
  await admin`UPDATE members SET auto_watch = true WHERE sub = 'dev-user'`
  for (const id of ids) await deletePage(db, fgaClient, app.searchDriver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
}, 60_000)

describe('auto-watch', () => {
  it('the creator watches the page they create', async () => {
    const id = await mk('AW create')
    expect(await watching('dev-user', id)).toBe(true)
  })

  it("a member's first publish watches the page and unwatching sticks across later edits", async () => {
    const id = await mk('AW edit')
    await publishAs(id, 'dev-user', 'first body') // publishing makes the page reachable for the editor
    expect(await watching(EDITOR, id)).toBe(false)
    await publishAs(id, EDITOR, 'edited by the editor')
    const w = await isWatching(db, { memberSub: EDITOR, resourceType: 'page', resourceId: id })
    expect(w.watching).toBe(true)

    expect(await deleteWatch(db, { id: w.id!, memberSub: EDITOR })).toBe(true)
    await publishAs(id, EDITOR, 'edited again by the editor')
    expect(await watching(EDITOR, id)).toBe(false)
  })

  it('another member’s publish notifies the watcher but not the actor', async () => {
    const id = await mk('AW fanout')
    await publishAs(id, 'dev-user', 'v1')
    await publishAs(id, EDITOR, 'v2 by editor') // editor auto-watches here
    await publishAs(id, 'dev-user', 'v3 by the creator')
    const [{ n }] = await admin<[{ n: number }]>`
      SELECT count(*)::int AS n FROM notifications nt JOIN feed_events fe ON fe.id = nt.event_id
      WHERE nt.member_sub = ${EDITOR} AND fe.page_id = ${id}`
    expect(n).toBeGreaterThan(0)
    const [{ self }] = await admin<[{ self: number }]>`
      SELECT count(*)::int AS self FROM notifications nt JOIN feed_events fe ON fe.id = nt.event_id
      WHERE nt.member_sub = 'dev-user' AND fe.page_id = ${id} AND fe.actor = 'user:dev-user'`
    expect(self).toBe(0)
  })

  it('opting out in account notifications creates no watch on create or publish', async () => {
    await updateAccountSettings(db, { subject: 'dev-user', autoWatch: false })
    try {
      expect((await getAccountSettings(db, { subject: 'dev-user' })).autoWatch).toBe(false)
      const id = await mk('AW opted out')
      expect(await watching('dev-user', id)).toBe(false)
      await publishAs(id, 'dev-user', 'published while opted out')
      expect(await watching('dev-user', id)).toBe(false)
    } finally {
      await updateAccountSettings(db, { subject: 'dev-user', autoWatch: true })
    }
    expect((await getAccountSettings(db, { subject: 'dev-user' })).autoWatch).toBe(true)
  })

  it('rejects a non-boolean setting', async () => {
    await expect(updateAccountSettings(db, { subject: 'dev-user', autoWatch: 'yes' as unknown as boolean })).rejects.toMatchObject({ statusCode: 400 })
  })
})
