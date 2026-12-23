// The baseline is read `FOR UPDATE` with a per-(page, member) ledger. The test holds the row lock until
// both publishes are blocked on it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, publishPage } from '../routes/pages.js'
import { ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const B = `bmr-b-${STAMP}`
let app: FastifyInstance
let T: PrivateTenant
let db: TenantDb
let spaceId = ''
let bId = ''

const doc = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))
const publish = (pageId: string) => publishPage(db, fgaClient, app.searchDriver, app.storageDriver, {
  pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}`, mentions: { valkey: app.valkey },
})

beforeAll(async () => {
  T = await privateTenant(admin, 'tmentionrace')
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb({ id: T.id, slug: T.slug, plan: 'business', isolation: 'logical' } as Tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: T.id, userId: OWNER, plan: 'business', name: `bmr-${STAMP}` })).id
  const [r] = await admin<{ id: string }[]>`INSERT INTO members (tenant_id, sub, display_name) VALUES (${T.id}, ${B}, ${B}) RETURNING id`
  bId = r!.id
  await ensureMembers(T.id, [B])
  await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T.id, userId: OWNER, grantee: `user:${B}`, capability: 'view', plan: 'business' })
  // SECURITY DEFINER so the runtime role needs no grant on the test-only log table.
  await admin.unsafe(`
    CREATE TABLE IF NOT EXISTS test_mention_enqueues_race (page_id TEXT, member_ids TEXT[]);
    CREATE OR REPLACE FUNCTION test_log_mention_enqueue_race() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN INSERT INTO test_mention_enqueues_race VALUES (NEW.page_id, NEW.member_ids); RETURN NEW; END $$;
    DROP TRIGGER IF EXISTS test_log_mention_enqueue_race ON mention_scan_outbox;
    CREATE TRIGGER test_log_mention_enqueue_race AFTER INSERT ON mention_scan_outbox
      FOR EACH ROW EXECUTE FUNCTION test_log_mention_enqueue_race();`)
}, 180_000)

afterAll(async () => {
  await admin.unsafe(`
    DROP TRIGGER IF EXISTS test_log_mention_enqueue_race ON mention_scan_outbox;
    DROP FUNCTION IF EXISTS test_log_mention_enqueue_race();
    DROP TABLE IF EXISTS test_mention_enqueues_race;`).catch(() => {})
  await admin`DELETE FROM mention_scan_outbox WHERE tenant_id = ${T.id}`.catch(() => {})
  await db?.release()
  await app?.close()
  await T?.dispose().catch(() => {})
  await admin.end()
  await pool.end()
}, 180_000)

describe('concurrent publishes of the same page', () => {
  it('both publishes succeed and the newly mentioned person is enqueued and notified once', async () => {
    const p = (await createPage(db, fgaClient, app.searchDriver, { tenantId: T.id, spaceId, userId: OWNER, title: 'race' })).id
    await admin`UPDATE pages SET ydoc = ${doc('v0')}, has_unpublished_changes = true WHERE id = ${p}`
    await publish(p)
    await admin`UPDATE pages SET ydoc = ${doc(`hello [@B](/members/${bId})`)}, has_unpublished_changes = true WHERE id = ${p}`
    await app.valkey.del(`rl:body-mention:${T.id}:${OWNER}`)

    let racing: Promise<unknown>[] = []
    await admin.begin(async (tx) => {
      await tx`SELECT id FROM pages WHERE id = ${p} FOR UPDATE`
      racing = [publish(p), publish(p)]
      let blocked = 0
      for (let i = 0; i < 400 && blocked < 2; i++) {
        await new Promise((r) => setTimeout(r, 25))
        blocked = (await admin<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database() AND pid <> pg_backend_pid()`)[0]!.n
      }
      expect(blocked, 'precondition: both publishes are waiting on the page row before it is released').toBeGreaterThanOrEqual(2)
    })
    const results = await Promise.all(racing) as { noop: boolean }[]
    expect(results.map((r) => r.noop), 'both are real publishes').toEqual([false, false])
    const rows = await admin<{ member_ids: string[] }[]>`SELECT member_ids FROM test_mention_enqueues_race WHERE page_id = ${p}`
    expect(rows.flatMap((r) => r.member_ids).filter((id) => id === bId), 'B is enqueued by one publish only (the lock)').toEqual([bId])
    const [{ n }] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications n JOIN feed_events e ON e.id = n.event_id
      WHERE e.page_id = ${p} AND e.event_type = 'mention' AND n.member_sub = ${B}`
    expect(n, 'B is notified once (end to end)').toBe(1)
  }, 120_000)
})
