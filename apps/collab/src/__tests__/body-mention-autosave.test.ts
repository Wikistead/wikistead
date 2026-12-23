// Mentions notify on publish only, so saving a draft through `storeYdoc` must queue nothing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as Y from 'yjs'
import postgres from 'postgres'
import { storeYdoc } from '../ydoc.js'
import { pool } from '../db.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const SUB = `bodymention-${Date.now().toString(36)}`
let spaceId = ''
let pageId = ''
let memberId = ''

const stateOf = (text: string): Uint8Array => {
  const d = new Y.Doc()
  d.getText('content').insert(0, text)
  return Y.encodeStateAsUpdate(d)
}
const outboxRows = async () => (await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM mention_scan_outbox WHERE page_id = ${pageId}`)[0]!.n
const mentionEvents = async () => (await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM feed_events WHERE page_id = ${pageId} AND event_type = 'mention'`)[0]!.n

beforeAll(async () => {
  spaceId = (await admin<{ id: string }[]>`INSERT INTO spaces (tenant_id, name) VALUES (${TENANT}, 'bodymention-space') RETURNING id`)[0]!.id
  pageId = (await admin<{ id: string }[]>`INSERT INTO pages (tenant_id, space_id, title) VALUES (${TENANT}, ${spaceId}, 'bodymention-page') RETURNING id`)[0]!.id
  memberId = (await admin<{ id: string }[]>`
    INSERT INTO members (tenant_id, sub, display_name, email) VALUES (${TENANT}, ${SUB}, 'Mentioned', ${`${SUB}@t.test`}) RETURNING id`)[0]!.id
})

afterAll(async () => {
  await admin`DELETE FROM mention_scan_outbox WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM feed_events WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${SUB}`.catch(() => {})
  await admin.end()
  await pool.end()
})

describe('a draft save never queues a body mention', () => {
  it('stores a draft that mentions a member without queuing a notification', async () => {
    const first = `Draft for [@Mentioned](/members/${memberId}).`
    const r1 = await storeYdoc(TENANT, pageId, stateOf(first))
    expect(r1.stored, 'the save was stored').toBe(true)
    // A second save that adds a mention.
    const second = `${first} Again [@Mentioned](/members/${memberId}) and more.`
    const r2 = await storeYdoc(TENANT, pageId, stateOf(second))
    expect(r2.stored).toBe(true)

    const [row] = await admin<{ has_unpublished_changes: boolean; published_md: string | null }[]>`
      SELECT has_unpublished_changes, published_md FROM pages WHERE id = ${pageId}`
    expect(row?.has_unpublished_changes, 'the draft is an unpublished change').toBe(true)
    expect(row?.published_md ?? null, 'and the page was never published').toBeNull()
    expect(await outboxRows(), 'no mention was queued by a draft save').toBe(0)
    expect(await mentionEvents(), 'no mention event').toBe(0)
  })
})
