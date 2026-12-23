import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createSpace } from '../routes/spaces.js'
import { createPage, publishPage, getPublished, toggleTask } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant

const BASE = `# Tasks\n\n- [ ] alpha\n- [ ] beta\n` // two unchecked task items: index 0, 1
// Simulate a collab draft save: persist ydoc + set the unpublished flag (as storeYdoc does).
const setDraft = (pageId: string, text: string) =>
  admin`UPDATE pages SET ydoc = ${Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))}, has_unpublished_changes = true WHERE id = ${pageId}`
const revisionCount = async (pageId: string) =>
  (await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${pageId}`)[0].n

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  const space = await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: 'task-toggle-space' })
  spaceId = space.id
  const page = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Task Toggle' })
  pageId = page.id
  // Publish the baseline so published_md == draft (both unchecked). revisions = 1.
  await setDraft(pageId, BASE)
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
}, 30_000)

afterAll(async () => {
  await app.searchDriver.deleteDoc(pageId).catch(() => {})
  await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 30_000)

// The success case runs last so the 409 cases compare against the unchecked baseline.
describe('task-checkbox toggle (no-revision)', () => {
  it('is edit-gated and rejects a non-editor (403)', async () => {
    await setDraft(pageId, `# Tasks\n\n- [x] alpha\n- [ ] beta\n`) // a valid single flip
    await expect(toggleTask(db, fgaClient, app.searchDriver, { pageId, subject: 'user:toggle-rando-xyz', createdBy: 'user:toggle-rando-xyz', index: 0 }))
      .rejects.toMatchObject({ statusCode: 403 }) // still 403: FGA edit is checked first
  })

  it('rejects (409) when the draft mixes in non-checkbox changes', async () => {
    // a checkbox flip plus other content
    await setDraft(pageId, `# Tasks\n\n- [x] alpha\n- [ ] beta\nstealth edit\n`)
    await expect(toggleTask(db, fgaClient, app.searchDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0 }))
      .rejects.toMatchObject({ statusCode: 409 })
  })

  it('rejects (409) when nothing flipped, or the flip is not at the claimed index', async () => {
    await setDraft(pageId, BASE) // identical to published → zero flips
    await expect(toggleTask(db, fgaClient, app.searchDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0 }))
      .rejects.toMatchObject({ statusCode: 409 })
    await setDraft(pageId, `# Tasks\n\n- [ ] alpha\n- [x] beta\n`) // beta (index 1) flipped
    await expect(toggleTask(db, fgaClient, app.searchDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0 }))
      .rejects.toMatchObject({ statusCode: 409 }) // but index 0 claimed
  })

  // `task_burst` means a concurrent request already published the flip, so the client keeps the
  // tick. `task_not_stored` means the flip never reached the draft (e.g. the collab socket was
  // refused), so the client must revert. The snapshots look the same, and the caller's `to` tells them apart.
  describe('distinguishing a lost flip from a burst', () => {
    it('returns a burst when the desired state matches published', async () => {
      // Published has `[ ] alpha` and the caller asks for `false`, so nothing is lost.
      await setDraft(pageId, BASE)
      await expect(toggleTask(db, fgaClient, app.searchDriver, {
        pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0, to: false,
      })).rejects.toMatchObject({ statusCode: 409, code: 'task_burst' })
    })

    it('returns not-stored when the desired state differs from published', async () => {
      // The caller asks for `true`, the draft never got it, and published still has `[ ]`.
      await setDraft(pageId, BASE)
      await expect(toggleTask(db, fgaClient, app.searchDriver, {
        pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0, to: true,
      })).rejects.toMatchObject({ statusCode: 409, code: 'task_not_stored' })
    })

    it('returns a burst when the caller sends no `to`', async () => {
      // Older clients do not send `to`.
      await setDraft(pageId, BASE)
      await expect(toggleTask(db, fgaClient, app.searchDriver, {
        pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0,
      })).rejects.toMatchObject({ statusCode: 409, code: 'task_burst' })
    })

    it('returns a burst for an unknown index', async () => {
      // `task_not_stored` would make the client revert a box it cannot see.
      await setDraft(pageId, BASE)
      await expect(toggleTask(db, fgaClient, app.searchDriver, {
        pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 99, to: true,
      })).rejects.toMatchObject({ statusCode: 409, code: 'task_burst' })
    })

    it('succeeds for a flip that reached the draft', async () => {
      // Uses its own page, since this publishes a flip and the other cases need the shared baseline.
      const own = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Task Toggle (own)' })
      try {
        await setDraft(own.id, BASE)
        await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: own.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
        await setDraft(own.id, `# Tasks\n\n- [x] alpha\n- [ ] beta\n`)
        await expect(toggleTask(db, fgaClient, app.searchDriver, {
          pageId: own.id, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0, to: true,
        })).resolves.toBeTruthy()
        expect((await getPublished(db, fgaClient, { pageId: own.id, subject: 'user:dev-user' })).publishedMd).toContain('- [x] alpha')
      } finally {
        await app.searchDriver.deleteDoc(own.id).catch(() => {})
        await admin`DELETE FROM revisions WHERE page_id = ${own.id}`.catch(() => {})
        await admin`DELETE FROM search_outbox WHERE page_id = ${own.id}`.catch(() => {})
        await admin`DELETE FROM checkbox_events WHERE page_id = ${own.id}`.catch(() => {})
        await admin`DELETE FROM pages WHERE id = ${own.id}`.catch(() => {})
      }
    })
  })

  it('publishes a single flip without creating a revision', async () => {
    const before = await revisionCount(pageId)
    expect(before).toBe(1) // just the baseline publish
    // the draft differs by exactly one flip (alpha checked)
    await setDraft(pageId, `# Tasks\n\n- [x] alpha\n- [ ] beta\n`)
    await toggleTask(db, fgaClient, app.searchDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 0 })

    const pub = await getPublished(db, fgaClient, { pageId, subject: 'user:dev-user' })
    expect(pub.publishedMd).toContain('- [x] alpha')
    expect(pub.publishedMd).toContain('- [ ] beta')
    expect(pub.hasUnpublishedChanges).toBe(false) // draft == published again
    expect(await revisionCount(pageId)).toBe(before) // no new revision

    // An audit row records who, which and the state. It is separate from revisions.
    const [ev] = await admin<[{ actor: string; checkbox_index: number; checked: boolean }]>`
      SELECT actor, checkbox_index, checked FROM checkbox_events WHERE page_id = ${pageId} ORDER BY created_at DESC LIMIT 1`
    expect(ev).toMatchObject({ actor: 'user:dev-user', checkbox_index: 0, checked: true })
  })

  // A fast clicker can publish several pending flips in one call, and each folded index needs an audit row.
  it('records one audit row per folded flip', async () => {
    // Its own page with three checkboxes, because the fold refuses a draft whose task list differs in shape.
    const burst = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Task Burst Audit' })
    try {
      await setDraft(burst.id, `# Tasks\n\n- [ ] alpha\n- [ ] beta\n- [ ] gamma\n`)
      await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: burst.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })

      // three flips reach the draft before the request that folds them
      await setDraft(burst.id, `# Tasks\n\n- [x] alpha\n- [x] beta\n- [x] gamma\n`)
      await toggleTask(db, fgaClient, app.searchDriver, { pageId: burst.id, subject: 'user:dev-user', createdBy: 'user:dev-user', index: 2 })

      const rows = await admin<{ checkbox_index: number; checked: boolean }[]>`
        SELECT checkbox_index, checked FROM checkbox_events WHERE page_id = ${burst.id} ORDER BY checkbox_index ASC`
      expect(rows.length, 'expected three audit rows').toBe(3)
      expect(rows.map((r) => r.checkbox_index), 'every folded index is named').toEqual([0, 1, 2])
      expect(rows.every((r) => r.checked), 'each row carries the state it was folded to').toBe(true)
    } finally {
      await app.searchDriver.deleteDoc(burst.id).catch(() => {})
      await admin`DELETE FROM checkbox_events WHERE page_id = ${burst.id}`.catch(() => {})
      await admin`DELETE FROM revisions WHERE page_id = ${burst.id}`.catch(() => {})
      await admin`DELETE FROM search_outbox WHERE page_id = ${burst.id}`.catch(() => {})
      await admin`DELETE FROM pages WHERE id = ${burst.id}`.catch(() => {})
    }
  })

  // The audit `actor` is createdBy (`guest:`/`user:`) to match revision attribution. The FGA subject
  // (`share_link:`) is passed separately and still gates the edit check.
  it('records the audit actor as createdBy (guest:), not the FGA subject (share_link:)', async () => {
    // published is now `[x] alpha, [ ] beta`. Flip beta (index 1).
    await setDraft(pageId, `# Tasks\n\n- [x] alpha\n- [x] beta\n`)
    await toggleTask(db, fgaClient, app.searchDriver, {
      pageId, subject: 'user:dev-user', createdBy: 'guest:demo-share-link', index: 1,
    })
    const [ev] = await admin<[{ actor: string; checkbox_index: number }]>`
      SELECT actor, checkbox_index FROM checkbox_events WHERE page_id = ${pageId} ORDER BY created_at DESC LIMIT 1`
    expect(ev).toMatchObject({ actor: 'guest:demo-share-link', checkbox_index: 1 })
    expect(ev.actor).not.toMatch(/^share_link:/)
  })
})
