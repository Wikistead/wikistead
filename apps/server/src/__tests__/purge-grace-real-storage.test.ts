import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { LogicalStorageDriver } from '../storage/driver.js'
import { drainStoragePurgeOutbox, enqueueStoragePurge, PURGE_GRACE_DAYS } from '../storage/purge-outbox.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const storage = new LogicalStorageDriver()
const STAMP = Date.now().toString(36)
let TENANT: string
let dispose: () => Promise<void>
const keys: string[] = []

async function present(key: string): Promise<boolean> {
  try { await storage.headObject(key); return true } catch { return false }
}
// Store a real object and queue it for purge `ageDays` ago.
async function queued(name: string, ageDays: number): Promise<string> {
  const key = `${TENANT}/avatars/real-purge-${name}-${STAMP}.png`
  keys.push(key)
  await storage.putObject(key, new Uint8Array([0x89, 0x50, 0x4e, 0x47, ageDays]), 'image/png')
  await admin.begin((tx) => enqueueStoragePurge(tx as never, { tenantId: TENANT, kind: 'member_avatar', s3Key: key }))
  await admin`UPDATE storage_purge_outbox SET created_at = now() - make_interval(days => ${ageDays}) WHERE tenant_id = ${TENANT} AND s3_key = ${key}`
  return key
}

beforeAll(async () => {
  const t = await privateTenant(admin, 'rpstorage')
  TENANT = t.id
  dispose = t.dispose
  await storage.ensureBucket()
}, 120_000)
afterAll(async () => {
  await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  for (const k of keys) await storage.deleteObject(k).catch(() => {})
  await dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 120_000)

describe('the purge outbox against a real S3-compatible store', () => {
  it('deletes an object past the grace and keeps one still inside it', async () => {
    const expired = await queued('expired', PURGE_GRACE_DAYS + 1)
    const inGrace = await queued('in-grace', PURGE_GRACE_DAYS - 1)
    expect(await present(expired), 'precondition: the expired object is in the store before the drain').toBe(true)
    expect(await present(inGrace), 'precondition: so is the one inside the grace').toBe(true)

    await drainStoragePurgeOutbox(storage)

    expect(await present(expired), 'past the grace: deleted from the real store').toBe(false)
    expect(await present(inGrace), 'inside the grace: still in the real store (a point-in-time restore may need it)').toBe(true)
    const left = await admin<{ s3_key: string }[]>`SELECT s3_key FROM storage_purge_outbox WHERE tenant_id = ${TENANT} ORDER BY s3_key`
    expect(left.map((r) => r.s3_key), 'only the in-grace row is still queued').toEqual([inGrace])
  }, 120_000)
})
