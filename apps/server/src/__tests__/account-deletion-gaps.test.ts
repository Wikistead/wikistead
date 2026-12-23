// Only the mail driver is a stand-in here.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.setConfig({ testTimeout: 60_000 })
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { DeleteBucketCommand, DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { mintConnectedMcpToken } from './helpers/mcp-connection.js'
import { registerAuthProvider, resetAuthProviders, type EmailMessage } from '@wikistead/hooks'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { createApiKey } from '../routes/api-keys.js'
import { acquireTenantDb, registry } from '../db/index.js'
import { scheduleAccountDeletion } from '../auth/account-deletion.js'
import { runAccountErasurePass, replayErasureJournal, type ErasureJobDeps } from '../auth/account-erasure-job.js'
import {
  ERASURE_JOURNAL_PREFIX, forgetJournalEntriesFor, journalKey, journalTargetFor, listJournal, memberIdHash,
  newJournalEntry, pruneJournal, writeJournalEntry,
} from '../auth/erasure-journal.js'
import { drainEmailOutbox } from '../email/outbox.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { ensureMembers } from './helpers/membership.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)

let app: FastifyInstance
let valkey: IORedis
let T: PrivateTenant, G: PrivateTenant, J: PrivateTenant
const asTenant = (p: PrivateTenant): Tenant => ({ id: p.id, slug: p.slug, plan: 'business', isolation: 'logical', seatQuantity: null })
const deps = (): ErasureJobDeps => ({ fga: fgaClient, valkey, searchDriver: app.searchDriver, storage: app.storageDriver })
const quiet = () => {}

const sub = (n: string) => `wlocal_acctgap-${n}-${STAMP}`
async function enrol(t: PrivateTenant, s: string, role: 'member' | 'admin' = 'member', email: string | null = `${s}@mail.test`): Promise<void> {
  const db = await acquireTenantDb(asTenant(t))
  try {
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: t.id, plan: 'business', seatQuantity: null }, { sub: s, email: email ?? undefined, name: s }, role, 'invite', 'local'))
  } finally { await db.release() }
}
const row = async (t: PrivateTenant, s: string) =>
  (await admin<{ id: string; deletion_requested_at: Date | null }[]>`SELECT id, deletion_requested_at FROM members WHERE tenant_id = ${t.id} AND sub = ${s}`)[0]
const schedule = (t: PrivateTenant, s: string) =>
  admin`UPDATE members SET deletion_requested_at = now(), deletion_due_at = now() + interval '30 days' WHERE tenant_id = ${t.id} AND sub = ${s}`
const unschedule = (t: PrivateTenant, s: string) =>
  admin`UPDATE members SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE tenant_id = ${t.id} AND sub = ${s}`
const makeDue = (t: PrivateTenant, s: string) =>
  admin`UPDATE members SET deletion_requested_at = now() - interval '31 days', deletion_due_at = now() - interval '1 minute' WHERE tenant_id = ${t.id} AND sub = ${s}`

const sent: { to: string; subject: string; text: string }[] = []
const capture = { send: async (m: EmailMessage) => { sent.push({ to: m.to, subject: m.subject, text: m.text ?? '' }) } } as never
const drain = () => drainEmailOutbox({ fallback: capture, log: () => {}, batch: 200 })

const PERSON = `acctgap-provider-${STAMP}`, SSO = sub('sso'), KEYED = sub('keyed'), MCP = sub('mcp')
const SOLE = sub('sole'), COLLEAGUE = sub('colleague'), SUSPENDED = sub('suspended-admin'), BYSTANDER = sub('bystander')
const R1 = sub('r1'), R2 = sub('r2')

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  valkey = new IORedis(TEST_VALKEY_URL)
  T = await privateTenant(admin, 'tacctgapa')
  G = await privateTenant(admin, 'tacctgapg')
  J = await privateTenant(admin, 'tacctgapj')
  for (const s of [PERSON, SSO, KEYED, MCP]) await enrol(T, s)
  // G has SOLE as its only active administrator, because the other administrator is suspended.
  await enrol(G, SOLE, 'admin'); await enrol(G, COLLEAGUE); await enrol(G, SUSPENDED, 'admin'); await enrol(G, BYSTANDER)
  await admin`UPDATE members SET role = 'member' WHERE tenant_id = ${G.id} AND sub = 'dev-user'`
  await deleteTuples(fgaClient, [{ user: 'user:dev-user', relation: 'admin', object: `tenant:${G.id}` }]).catch(() => {})
  await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${G.id} AND sub = ${SUSPENDED}`
  for (const s of [R1, R2]) await enrol(J, s)
}, 60_000)

afterAll(async () => {
  resetAuthProviders()
  for (const t of [T, G, J]) {
    for (const k of await app.storageDriver.listObjects(`${ERASURE_JOURNAL_PREFIX}${t.id}/`)) await app.storageDriver.deleteObject(k).catch(() => {})
    registry.forget(t as never)
  }
  await admin`DELETE FROM member_erasures WHERE tenant_id IN (${T.id}, ${G.id}, ${J.id})`.catch(() => {})
  await admin`DELETE FROM email_outbox WHERE tenant_id IN (${T.id}, ${G.id}, ${J.id})`.catch(() => {})
  for (const t of [T, G, J]) await t.dispose().catch(() => {})
  await valkey.quit(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('the grace hold binds a person\'s Bearer, MCP and API-key credentials', () => {
  const get = (url: string, headers: Record<string, string>) => app.inject({ method: 'GET', url, headers: { host: T.H.host, ...headers } })
  const held = (r: { statusCode: number; json: () => { code?: string } }) => r.statusCode === 403 && r.json().code === 'account_deletion_scheduled'

  it('holds the dev bearer on every route but the interstitial until cancelled', async () => {
    await schedule(T, 'dev-user')
    try {
      expect(held(await get('/spaces', T.AUTH))).toBe(true)
      expect((await get('/auth/me', T.AUTH)).statusCode, 'the interstitial\'s own read stays open').toBe(200)
    } finally { await unschedule(T, 'dev-user') }
    expect((await get('/spaces', T.AUTH)).statusCode, 'released at once').toBe(200)
  })

  it('holds a principal asserted by an auth provider', async () => {
    registerAuthProvider({ name: 'acctgap', verify: async (token) => (token === 'acctgap-vouched' ? { sub: PERSON, groups: [] } : null) })
    try {
      const auth = { authorization: 'Bearer acctgap-vouched' }
      expect((await get('/spaces', auth)).statusCode, 'before the request').toBe(200)
      await schedule(T, PERSON)
      expect(held(await get('/spaces', auth))).toBe(true)
      await unschedule(T, PERSON)
      expect((await get('/spaces', auth)).statusCode, 'after a cancel').toBe(200)
    } finally { resetAuthProviders(); await unschedule(T, PERSON) }
  })

  it('blocks an MCP access token while deletion is scheduled', async () => {
    const token = await mintConnectedMcpToken(admin, { tenantId: T.id, sub: MCP, scopes: ['read'] })
    const call = () => app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: T.H.host, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect((await call()).statusCode, 'before the request').toBe(200)
    await schedule(T, MCP)
    try { expect((await call()).statusCode).toBe(401) } finally { await unschedule(T, MCP) }
    expect((await call()).statusCode, 'after a cancel').toBe(200)
  })

  it('revokes API keys when deletion is scheduled', async () => {
    const db = await acquireTenantDb(asTenant(T))
    try {
      const key = (await createApiKey(db, { tenantId: T.id, plan: 'business', ownerUserId: KEYED, name: 'acctgap-key', scope: 'write' })).plaintext
      const call = () => app.inject({ method: 'GET', url: '/v1/spaces', headers: { host: T.H.host, authorization: `Bearer ${key}` } })
      expect((await call()).statusCode, 'before the request').toBe(200)
      expect(await scheduleAccountDeletion(db, asTenant(T), KEYED)).not.toBeNull()
      expect((await call()).statusCode).toBe(401)
    } finally { await db.release() }
  })
})

describe('a member with no password is told about their request', () => {
  it('mails an SSO-only member in their locale with the purge date', async () => {
    expect((await admin`SELECT 1 FROM local_credentials WHERE tenant_id = ${T.id} AND member_sub = ${SSO}`).length, 'no password').toBe(0)
    await admin`UPDATE members SET locale = 'ja' WHERE tenant_id = ${T.id} AND sub = ${SSO}`
    const db = await acquireTenantDb(asTenant(T))
    try { expect(await scheduleAccountDeletion(db, asTenant(T), SSO)).not.toBeNull() } finally { await db.release() }
    sent.length = 0
    await drain()
    const mine = sent.filter((m) => m.to === `${SSO}@mail.test`)
    expect(mine).toHaveLength(1)
    expect(mine[0]!.subject).toContain('アカウントの削除を受け付けました')
    expect(mine[0]!.text).toMatch(/\d{4}/)
  })
})

describe('the sole-admin block is mailed to the workspace\'s other administrators', () => {
  it('mails the person and other admins, including suspended ones, but not members', async () => {
    await makeDue(G, SOLE)
    const r = await runAccountErasurePass(deps(), { tenantIds: [G.id], log: quiet })
    expect(r.blocked).toBe(1)
    const rows = await admin<{ member_sub: string; class: string }[]>`SELECT member_sub, class FROM email_outbox WHERE tenant_id = ${G.id}`
    expect(rows.filter((x) => x.class === 'account_deletion_blocked_sole_admin').map((x) => x.member_sub)).toEqual([SOLE])
    expect(rows.filter((x) => x.class === 'account_deletion_blocked_admin_notice').map((x) => x.member_sub)).toEqual([SUSPENDED])
    expect(await admin`SELECT 1 FROM email_outbox WHERE tenant_id <> ${G.id} AND class = 'account_deletion_blocked_admin_notice' AND member_sub IN (${SOLE}, ${SUSPENDED}, ${BYSTANDER})`).toHaveLength(0)

    sent.length = 0
    await drain()
    const notice = sent.filter((m) => m.to === `${SUSPENDED}@mail.test`)
    expect(notice, 'the suspended administrator is still reached').toHaveLength(1)
    expect(notice[0]!.text, 'it names nobody').not.toContain(SOLE)
    expect(sent.some((m) => m.to === `${BYSTANDER}@mail.test` || m.to === `${COLLEAGUE}@mail.test`)).toBe(false)
  })
})

describe('the erasure journal against the real S3-compatible store', () => {
  const s3 = () => new S3Client({
    region: process.env.S3_REGION ?? 'us-east-1', endpoint: process.env.S3_ENDPOINT, forcePathStyle: true,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY!, secretAccessKey: process.env.S3_SECRET_KEY! },
  })
  const env = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  const saved = { b: process.env.ERASURE_JOURNAL_BUCKET, p: process.env.ERASURE_JOURNAL_PREFIX }
  const restore = () => { env('ERASURE_JOURNAL_BUCKET', saved.b); env('ERASURE_JOURNAL_PREFIX', saved.p) }

  it('writes, reads and replays through the real store in the default location', async () => {
    restore()
    const r1 = (await row(J, R1))!
    await makeDue(J, R1)
    expect((await runAccountErasurePass(deps(), { tenantIds: [J.id], log: quiet })).erased).toBe(1)
    // Read the store directly. The journal listing is not used here.
    const keys = await app.storageDriver.listObjects(`${ERASURE_JOURNAL_PREFIX}${J.id}/`)
    expect(keys).toHaveLength(1)
    const listed = await listJournal(app.storageDriver, { tenantId: J.id })
    expect(listed.unreadable).toEqual([])
    expect(listed.entries.map((e) => e.entry.memberIdHash)).toEqual([memberIdHash(J.id, r1.id)])

    // After a "restore" the member comes back with the same internal id, and the replay erases it again.
    await admin`INSERT INTO members (id, tenant_id, sub, email, display_name, role) VALUES (${r1.id}, ${J.id}, ${R1}, ${`${R1}@mail.test`}, ${R1}, 'member')`
    await ensureMembers(J.id, [R1])
    const replay = await replayErasureJournal(deps(), { log: quiet })
    expect(replay.failures).toEqual([])
    expect(replay.reErased).toBeGreaterThanOrEqual(1)
    expect(await row(J, R1), 'erased again').toBeUndefined()
  })

  it('writes to a dedicated bucket and still reads, withdraws and prunes the old location', async () => {
    // Fail a stuck S3 call (e.g. no free volume slot for a new bucket) with a named error before the test timeout.
    const bounded = <T,>(what: string, p: Promise<T>, ms = 20_000): Promise<T> => {
      let t: NodeJS.Timeout
      const stuck = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`S3 call stuck for ${ms} ms: ${what} (check the test SeaweedFS volume slots)`)), ms) })
      return Promise.race([p, stuck]).finally(() => clearTimeout(t))
    }
    const bucket = `wks-journal-acctgap-${STAMP}`
    try {
      // An entry in the default location.
      restore()
      const r2 = (await row(J, R2))!
      const legacy = newJournalEntry({ tenantId: J.id, tombstone: `wdel_legacy-${STAMP}`, memberId: r2.id })
      await writeJournalEntry(app.storageDriver, legacy)
      expect(await app.storageDriver.listObjects(journalKey(legacy))).toHaveLength(1)

      env('ERASURE_JOURNAL_BUCKET', bucket); env('ERASURE_JOURNAL_PREFIX', 'journal-x')
      const target = journalTargetFor(app.storageDriver)
      expect(target.write.prefix).toBe('journal-x/')
      expect(target.legacy).toHaveLength(1)

      const fresh = newJournalEntry({ tenantId: J.id, tombstone: `wdel_fresh-${STAMP}`, memberId: `${r2.id}-other` })
      const key = await bounded('write into the dedicated journal bucket', writeJournalEntry(app.storageDriver, fresh))
      expect(key).toBe(`journal-x/${J.id}/${key.split('/').pop()}`)
      // The new entry is in the dedicated bucket.
      expect(await app.storageDriver.listObjects(key)).toEqual([])
      expect(await new LogicalStorageDriver({ bucket }).listObjects(key)).toEqual([key])

      // The listing used by replay sees both locations.
      const mine = async () => (await listJournal(app.storageDriver, { tenantId: J.id })).entries.map((e) => e.entry.tombstone).filter((t) => t.endsWith(`-${STAMP}`)).sort()
      const all = await mine()
      expect(all).toEqual([`wdel_fresh-${STAMP}`, `wdel_legacy-${STAMP}`])

      // A cancel withdraws the legacy entry too.
      expect(await forgetJournalEntriesFor(app.storageDriver, J.id, r2.id)).toBe(1)
      expect(await app.storageDriver.listObjects(journalKey(legacy))).toEqual([])

      // Retention pruning covers both locations.
      const old = newJournalEntry({ tenantId: J.id, tombstone: `wdel_old-${STAMP}`, memberId: 'x', at: new Date(Date.now() - 20 * 86_400_000) })
      await writeJournalEntry(app.storageDriver, old)
      const oldLegacy = newJournalEntry({ tenantId: J.id, tombstone: `wdel_oldlegacy-${STAMP}`, memberId: 'y', at: new Date(Date.now() - 20 * 86_400_000) })
      await app.storageDriver.putObject(journalKey(oldLegacy), new TextEncoder().encode(JSON.stringify(oldLegacy)), 'application/json')
      const pruned = await pruneJournal(app.storageDriver)
      expect(pruned.deleted).toBe(2)
      expect(await mine()).toEqual([`wdel_fresh-${STAMP}`])
    } finally {
      const client = s3()
      for (const k of await new LogicalStorageDriver({ bucket }).listObjects('').catch(() => [] as string[])) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: k })).catch(() => {})
      }
      const left = await client.send(new ListObjectsV2Command({ Bucket: bucket })).catch(() => null)
      if (left && (left.Contents ?? []).length === 0) await client.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => {})
      restore()
    }
  })
})
