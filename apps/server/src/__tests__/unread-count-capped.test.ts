// NotificationBell shows "99+" above 99 and polls this query.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { unreadCount, UNREAD_BADGE_CAP } from '../routes/notifications.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SUB = `unreadcap-${STAMP}`
// well past the cap
const N = UNREAD_BADGE_CAP + 25

let tenant: Tenant
let db: TenantDb
let eventId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  // Rows are inserted directly because only the counting is under test. One `feed_events` parent row covers all.
  const [ev] = await admin<{ id: string }[]>`
    INSERT INTO feed_events (tenant_id, event_type, actor, page_id)
    VALUES (${tenant.id}, 'page.published', ${`user:${SUB}`}, NULL) RETURNING id`
  eventId = ev!.id
  for (let i = 0; i < N; i++) {
    await admin`
      INSERT INTO notifications (tenant_id, event_id, member_sub, read_at)
      VALUES (${tenant.id}, ${eventId}, ${SUB}, NULL)`
  }
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM notifications WHERE member_sub = ${SUB}`.catch(() => {})
  await admin`DELETE FROM feed_events WHERE id = ${eventId}`.catch(() => {})
  await db.release()
  await pool.end()
  await admin.end()
}, 180_000)

describe('unread badge count cap', () => {
  it('does not count past the cap, however many rows there are', async () => {
    const n = await unreadCount(db, { memberSub: SUB })
    expect(n, `${N} unread rows counted as ${n}`).toBeLessThanOrEqual(UNREAD_BADGE_CAP + 1)
  }, 180_000)

  it('returns more than 99 so the badge can show "99+"', async () => {
    // Capping at exactly 99 would show "99" for a member with thousands. The extra one allows "99+".
    expect(await unreadCount(db, { memberSub: SUB })).toBe(UNREAD_BADGE_CAP + 1)
  }, 180_000)

  it('returns the exact count under the cap', async () => {
    // The count is capped and still tracks the rows.
    const few = `${SUB}-few`
    for (let i = 0; i < 3; i++) {
      await admin`INSERT INTO notifications (tenant_id, event_id, member_sub, read_at)
                  VALUES (${tenant.id}, ${eventId}, ${few}, NULL)`
    }
    try {
      expect(await unreadCount(db, { memberSub: few })).toBe(3)
    } finally {
      await admin`DELETE FROM notifications WHERE member_sub = ${few}`.catch(() => {})
    }
  }, 180_000)
})
