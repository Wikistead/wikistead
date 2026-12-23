import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { fgaClient, writeTuples, readObjectTuples, deleteObjectTuples, groupFgaId } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { drainStoragePurgeOutbox } from '../storage/purge-outbox.js'
import {
  runWorkspaceRemovalSweep, claimRemoval, registerRemovalSweepHooks, REMOVAL_BILLING_ENDED_ACTION, resetRemovalSweepHooks, planRemovalTables, removalSweepLockKey, REMOVAL_SURVIVORS, REMOVAL_SWEEP_ACTOR, type RemovalStep,
} from '../tenant-sweep/removal.js'
import { readOperatorChain } from '../audit/operator-ledger.js'
import { WORKSPACE_REMOVAL_GRACE_DAYS } from '../routes/workspace-removal.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!, { onnotice: () => {} })
const search = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const deps = { fga: fgaClient, search }
const STAMP = Date.now().toString(36)
const quiet = () => {}

interface Fixture {
  id: string
  slug: string
  space: string
  page: string
  group: string
  queuedGroup: string
  keys: { attachment: string; avatar: string; logo: string; export: string }
}

function fixture(tag: string): Fixture {
  const slug = `trmsweep${tag}-${STAMP}`
  const id = `tenant_${slug}`
  return {
    id, slug,
    space: `space_${slug}`,
    page: `page_${slug}`,
    group: groupFgaId(id, 'engineering'),
    queuedGroup: groupFgaId(id, 'departed'),
    keys: {
      attachment: `${id}/attachments/${slug}.png`,
      avatar: `avatars/${slug}.png`, // avatars do not carry the tenant id
      logo: `${id}/branding/${slug}.png`,
      export: `${id}/data-exports/${slug}.zip`,
    },
  }
}

const all: Fixture[] = []

async function seed(f: Fixture, removal: { daysAgo: number } | null): Promise<void> {
  all.push(f)
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${f.id}, ${f.slug}, 'business')`
  if (removal) {
    await admin`UPDATE tenants SET deleted_at = now() - make_interval(days => ${removal.daysAgo}), deletion_requested_by = 'urmsweep' WHERE id = ${f.id}`
  }
  await admin`INSERT INTO members (tenant_id, sub, email, role, groups, avatar_image_key)
    VALUES (${f.id}, 'urmsweep', ${`urmsweep@${f.slug}.test`}, 'admin', ${['engineering']}, ${f.keys.avatar})`
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${f.id}` // clear before claiming the one-per-tenant row
  await admin`INSERT INTO tenant_settings (tenant_id, logo_key) VALUES (${f.id}, ${f.keys.logo})`
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${f.space}, ${f.id}, ${f.space})`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${f.page}, ${f.id}, ${f.space}, ${`${f.slug}-title`}, ${Buffer.from([])})`
  await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status)
    VALUES (${`att_${f.slug}`}, ${f.id}, ${f.page}, 'f.png', 'image/png', 4, ${f.keys.attachment}, 'confirmed')`
  await admin`INSERT INTO member_data_exports (tenant_id, member_sub, status, object_name, size_bytes, ready_at, expires_at)
    VALUES (${f.id}, 'urmsweep', 'ready', ${f.keys.export}, 4, now(), now() + interval '7 days')`
  // A disclosure row must survive and a queued tuple delete must be delivered.
  await admin`INSERT INTO tenant_transparency_log (tenant_id, seq, actor, action, reason, target, at, prev_hash, hash)
    VALUES (${f.id}, 1, 'operator-rmsweep', 'tenant.oidc_recovered', 'support_ticket', ${`tenant:${f.id}`}, ${new Date().toISOString()}, 'genesis', ${`h-${f.slug}`})`
  await admin`INSERT INTO fga_tuple_outbox (tenant_id, subject, relation, object) VALUES (${f.id}, 'user:departed-rmsweep', 'member', ${`group:${f.queuedGroup}`})`

  for (const k of Object.values(f.keys)) await storage.putObject(k, new Uint8Array([1, 7, 1, 5]), 'application/octet-stream')
  await writeTuples(fgaClient, [
    { user: 'user:urmsweep', relation: 'admin', object: `tenant:${f.id}` },
    { user: 'user:urmsweep', relation: 'manager', object: `space:${f.space}` },
    { user: 'user:urmsweep', relation: 'member', object: `group:${f.group}` },
    { user: 'user:departed-rmsweep', relation: 'member', object: `group:${f.queuedGroup}` },
  ])
  await search.upsertDoc({
    id: f.page, tenantId: f.id, spaceId: f.space, title: `${f.slug}-title`,
    body: '', viewerUsers: ['user:urmsweep'], viewerGroups: [], isPublic: false, updatedAt: Date.now(),
  })
}

async function present(key: string): Promise<boolean> {
  try { await storage.headObject(key); return true } catch { return false }
}
const indexed = async (f: Fixture) =>
  (await search.search({ tenantId: f.id, userId: 'urmsweep', groups: [], q: `${f.slug}-title`, omitViewerFilter: true })).some((h) => h.id === f.page)
const tuplesOf = async (f: Fixture) => [
  ...await readObjectTuples(fgaClient, `tenant:${f.id}`),
  ...await readObjectTuples(fgaClient, `space:${f.space}`),
  ...await readObjectTuples(fgaClient, `group:${f.group}`),
  ...await readObjectTuples(fgaClient, `group:${f.queuedGroup}`),
]
const tenantRow = async (f: Fixture) => (await admin`SELECT id FROM tenants WHERE id = ${f.id}`).length
const queuedObjects = async (f: Fixture) => [...await admin<{ s3_key: string; kind: string }[]>`
  SELECT s3_key, kind FROM storage_purge_outbox WHERE tenant_id = ${f.id}`].sort((a, b) => a.s3_key.localeCompare(b.s3_key))

/** Rows of `f` across every table the removal plan empties */
async function rowsLeft(f: Fixture): Promise<Record<string, number>> {
  const { ordered } = await planRemovalTables(admin)
  const out: Record<string, number> = {}
  for (const t of ordered) {
    const [{ c }] = await admin.unsafe<[{ c: number }]>(`SELECT count(*)::int AS c FROM "${t}" WHERE tenant_id = $1`, [f.id])
    if (c > 0) out[t] = c
  }
  return out
}

/** Everything `f` had, still there. */
async function expectUntouched(f: Fixture, label: string): Promise<void> {
  expect(await tenantRow(f), `${label}: tenant row`).toBe(1)
  expect(await rowsLeft(f), `${label}: rows`).toMatchObject({ members: 1, tenant_settings: 1, spaces: 1, pages: 1, attachments: 1, member_data_exports: 1 })
  expect((await tuplesOf(f)).length, `${label}: tuples`).toBe(4)
  expect(await indexed(f), `${label}: search document`).toBe(true)
  for (const k of Object.values(f.keys)) expect(await present(k), `${label}: object ${k}`).toBe(true)
  expect(await queuedObjects(f), `${label}: nothing queued for purge`).toEqual([])
  const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM fga_tuple_outbox WHERE tenant_id = ${f.id}`
  expect(n, `${label}: tuple queue should be untouched`).toBe(1)
}

/** Everything `f` had is gone, with objects going through the outbox. */
async function expectRemoved(f: Fixture, label: string): Promise<void> {
  expect(await tenantRow(f), `${label}: tenant row`).toBe(0)
  expect(await rowsLeft(f), `${label}: rows`).toEqual({})
  expect(await tuplesOf(f), `${label}: tuples`).toEqual([])
  expect(await indexed(f), `${label}: search document`).toBe(false)
  const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM fga_tuple_outbox WHERE tenant_id = ${f.id}`
  expect(n, `${label}: queued tuple delete should be delivered`).toBe(0)
  const [{ m }] = await admin<[{ m: number }]>`SELECT count(*)::int AS m FROM tenant_sweep_manifests WHERE tenant_id = ${f.id}`
  expect(m, `${label}: manifest should be deleted`).toBe(0)
  // Every object queued exactly once, with its kind.
  expect(await queuedObjects(f), `${label}: objects queued`).toEqual([
    { s3_key: f.keys.avatar, kind: 'member_avatar' },
    { s3_key: f.keys.attachment, kind: 'attachment' },
    { s3_key: f.keys.logo, kind: 'tenant_logo' },
    { s3_key: f.keys.export, kind: 'data_export' },
  ].sort((a, b) => a.s3_key.localeCompare(b.s3_key)))
}

beforeAll(async () => {
  await storage.ensureBucket()
  // A fresh index has no filterable attributes until ensureIndex runs.
  await search.ensureIndex()
}, 60_000)

afterAll(async () => {
  for (const f of all) {
    await admin`DELETE FROM tenant_sweep_manifests WHERE tenant_id = ${f.id}`.catch(() => {})
    const { ordered } = await planRemovalTables(admin)
    for (const t of ordered) await admin.unsafe(`DELETE FROM "${t}" WHERE tenant_id = $1`, [f.id]).catch(() => {})
    for (const t of ['storage_purge_outbox', 'fga_tuple_outbox', 'tenant_transparency_log']) await admin.unsafe(`DELETE FROM ${t} WHERE tenant_id = $1`, [f.id]).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${f.id}`.catch(() => {})
    for (const o of [`tenant:${f.id}`, `space:${f.space}`, `page:${f.page}`, `group:${f.group}`, `group:${f.queuedGroup}`]) await deleteObjectTuples(fgaClient, o).catch(() => {})
    await search.deleteDoc(f.page).catch(() => {})
    for (const k of Object.values(f.keys)) await storage.deleteObject(k).catch(() => {})
  }
  await admin.end(); await pool.end()
}, 120_000)

describe('the removal plan', () => {
  it('derives a real table set from the schema, children first, without the named survivors', async () => {
    const { ordered } = await planRemovalTables(admin)
    console.log(`removal plan: ${ordered.length} table(s) emptied, ${REMOVAL_SURVIVORS.length} survivor(s)`)
    expect(ordered.length).toBeGreaterThan(40)
    for (const s of REMOVAL_SURVIVORS) expect(ordered, s.table).not.toContain(s.table)
    expect(ordered).not.toContain('tenants')
    for (const t of ['members', 'pages', 'spaces', 'attachments', 'audit_log', 'email_outbox', 'webhook_outbox', 'search_outbox']) expect(ordered).toContain(t)
  })
})

describe('the sweep removes an expired workspace and only it', () => {
  const A = fixture('a'); const B = fixture('b'); const C = fixture('c')

  it('removes expired A from every store and leaves B and C untouched', async () => {
    await seed(A, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 1 })
    await seed(B, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS - 1 })
    await seed(C, null)
    for (const f of [A, B, C]) await expectUntouched(f, `${f.slug} before`)

    const report = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [A.id, B.id, C.id], log: quiet })
    expect(report.failed).toEqual([])
    expect(report.swept).toEqual([A.id])

    await expectRemoved(A, 'A')
    await expectUntouched(B, 'B')
    await expectUntouched(C, 'C')
  }, 120_000)

  it("keeps A's ledger and transparency rows, and the ledger verifies", async () => {
    const actions = await admin<{ action: string }[]>`
      SELECT action FROM operator_audit_log WHERE target = ${`tenant:${A.id}`} AND actor = ${REMOVAL_SWEEP_ACTOR} ORDER BY seq`
    expect(actions.map((a) => a.action)).toEqual(['tenant.removal_sweep_started', 'tenant.removal_swept'])
    // The disclosure is still there, plus the sweep's own two entries where a transparency projector exists.
    const disclosures = await admin<{ hash: string }[]>`SELECT hash FROM tenant_transparency_log WHERE tenant_id = ${A.id}`
    expect(disclosures.map((d) => d.hash), 'the transparency record outlives the workspace').toContain(`h-${A.slug}`)
    const { verdict } = await readOperatorChain(admin)
    expect(verdict.valid, JSON.stringify(verdict)).toBe(true)
  })

  it('deletes queued objects after the grace period', async () => {
    // The grace is PURGE_GRACE_DAYS; age the rows instead of waiting.
    await admin`UPDATE storage_purge_outbox SET created_at = now() - interval '15 days' WHERE tenant_id = ${A.id}`
    for (let i = 0; i < 5 && (await queuedObjects(A)).length > 0; i++) await drainStoragePurgeOutbox(storage, { batch: 500 })
    expect(await queuedObjects(A)).toEqual([])
    for (const k of Object.values(A.keys)) expect(await present(k), k).toBe(false)
    for (const k of Object.values(B.keys)) expect(await present(k), `B ${k}`).toBe(true)
  }, 120_000)
})

describe('a crash between steps resumes against the same manifest', () => {
  for (const crashAfter of ['claim', 'billing', 'hostnames', 'database', 'fga', 'search'] as const satisfies readonly RemovalStep[]) {
    it(`killed after the ${crashAfter} step, the next pass finishes the removal`, async () => {
      const X = fixture(`x${crashAfter.slice(0, 3)}`)
      const Y = fixture(`y${crashAfter.slice(0, 3)}`)
      await seed(X, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 3 })
      await seed(Y, null)

      const crash = (_t: string, step: RemovalStep) => { if (step === crashAfter) throw new Error(`simulated crash after ${step}`) }
      const first = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [X.id, Y.id], log: quiet, afterStep: crash })
      expect(first.swept).toEqual([])
      expect(first.failed.map((f) => f.tenantId)).toEqual([X.id])

      // The tenant row and manifest are both still there.
      expect(await tenantRow(X)).toBe(1)
      const manifests = await admin<{ id: string }[]>`SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${X.id}`
      expect(manifests).toHaveLength(1)
      const [{ started }] = await admin<[{ started: boolean }]>`SELECT removal_sweep_started_at IS NOT NULL AS started FROM tenants WHERE id = ${X.id}`
      expect(started, 'removal should be marked started').toBe(true)

      const second = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [X.id, Y.id], log: quiet })
      expect(second.failed).toEqual([])
      expect(second.swept).toEqual([X.id])
      expect(second.resumed).toEqual([X.id])
      await expectRemoved(X, `X after a crash after ${crashAfter}`)
      await expectUntouched(Y, `Y beside a crash after ${crashAfter}`)

      const third = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [X.id, Y.id], log: quiet })
      expect(third.swept, 'nothing left to sweep').toEqual([])
      expect(await queuedObjects(X), 'and queues nothing twice').toHaveLength(4)
    }, 180_000)
  }
})

describe('a restore that wins the row lock is never swept', () => {
  it('leaves the workspace when a restore commits while the sweep waits', async () => {
    const R = fixture('r')
    await seed(R, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 1 })

    // The restore route's UPDATE, holding the row lock mid-transaction.
    const restore = await admin.reserve()
    try {
      await restore`BEGIN`
      await restore`UPDATE tenants SET deleted_at = NULL, deletion_requested_by = NULL WHERE id = ${R.id} AND removal_sweep_started_at IS NULL`
      const pass = runWorkspaceRemovalSweep(admin, deps, { tenantIds: [R.id], log: quiet })
      // Wait until the sweep is blocked on the row lock.
      let waiting = false
      for (let i = 0; i < 100 && !waiting; i++) {
        const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FROM tenants WHERE id =%FOR UPDATE%'`
        waiting = n > 0
        if (!waiting) await new Promise((r) => setTimeout(r, 50))
      }
      expect(waiting, 'sweep should be waiting on the lock').toBe(true)
      await restore`COMMIT`
      const report = await pass
      expect(report.failed).toEqual([])
      expect(report.swept, 'restored workspace should not be swept').toEqual([])
    } finally {
      restore.release()
    }
    await expectUntouched(R, 'R')
    const [{ m }] = await admin<[{ m: number }]>`SELECT count(*)::int AS m FROM tenant_sweep_manifests WHERE tenant_id = ${R.id}`
    expect(m, 'no manifest expected').toBe(0)
  }, 120_000)
})

describe('sweep refusals', () => {
  it('re-checks the window when claiming, even for a named workspace', async () => {
    // The candidate query filters on the window too, but a restore can land between that read and the claim.
    const D = fixture('d')
    await seed(D, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS - 1 })
    expect(await claimRemoval(admin, D.id)).toEqual({ kind: 'not_due' })
    const [t] = await admin<{ started: Date | null }[]>`SELECT removal_sweep_started_at AS started FROM tenants WHERE id = ${D.id}`
    expect(t!.started, 'should not be claimed').toBeNull()
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM tenant_sweep_manifests WHERE tenant_id = ${D.id}`
    expect(n, 'no manifest expected').toBe(0)
    await expectUntouched(D, 'D')
  }, 120_000)

  it('an expired namespace-isolated workspace is never touched and is reported', async () => {
    const N = fixture('n')
    await seed(N, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 1 })
    await admin`UPDATE tenants SET isolation = 'namespace' WHERE id = ${N.id}`
    try {
      const report = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [N.id], log: quiet })
      expect(report.skippedNamespace).toEqual([N.id])
      expect(report.swept).toEqual([])
      await expectUntouched(N, 'N')
    } finally {
      await admin`UPDATE tenants SET isolation = 'logical' WHERE id = ${N.id}`
    }
  }, 120_000)

  it('skips a workspace held by another runner', async () => {
    const L = fixture('l')
    await seed(L, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 1 })
    const other = await admin.reserve()
    try {
      await other`SELECT pg_advisory_lock(${removalSweepLockKey(L.id)})`
      const report = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [L.id], log: quiet })
      expect(report.skippedLocked).toEqual([L.id])
      await expectUntouched(L, 'L')
    } finally {
      await other`SELECT pg_advisory_unlock(${removalSweepLockKey(L.id)})`
      other.release()
    }
  }, 120_000)
})

describe('a billing failure at the request reaches the operator ledger once', () => {
  it('records it on the first pass, not again on the second, and reports it on both', async () => {
    const F = fixture('f')
    await seed(F, { daysAgo: 3 })
    await admin`UPDATE tenants SET removal_billing_failed_at = now() WHERE id = ${F.id}`
    const first = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [F.id], log: quiet })
    const second = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [F.id], log: quiet })
    expect(first.billingUnreconciled).toEqual([F.id])
    expect(second.billingUnreconciled, 'should still be reported').toEqual([F.id])
    const entries = await admin`SELECT seq FROM operator_audit_log WHERE target = ${`tenant:${F.id}`} AND action = 'tenant.removal_billing_unreconciled'`
    expect(entries).toHaveLength(1)
    expect(first.swept, 'nothing should be removed').toEqual([])
    await expectUntouched(F, 'F')
  }, 120_000)
})

describe('custom hostname cleanup', () => {
  const H = fixture('h')
  const tenantDomain = `docs-${STAMP}.hrmsweep.example.test`
  const shellDomain = `shell-${STAMP}.hrmsweep.example.test`
  afterAll(() => resetRemovalSweepHooks())
  const domainRows = async () => (await admin<{ domain: string }[]>`SELECT domain FROM custom_domains WHERE tenant_id = ${H.id} ORDER BY domain`).map((r) => r.domain)

  it('names only tenant-owned domains to the hook, and a failing hook keeps the workspace', async () => {
    await seed(H, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 2 })
    await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status) VALUES (${H.id}, ${tenantDomain}, 'tokrmsweeph', 'verified')`
    await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status, source) VALUES (${H.id}, ${shellDomain}, 'tokrmsweeps', 'verified', 'shell')`
    const calls: { tenantId: string; domains: string[] }[] = []
    let failing = true
    registerRemovalSweepHooks({ removeCustomHostnames: async (tenantId, domains) => {
      calls.push({ tenantId, domains })
      if (failing) throw new Error('cloudflare 503')
    } })

    const first = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [H.id], log: quiet })
    expect(first.swept).toEqual([])
    expect(first.failed).toEqual([{ tenantId: H.id, step: 'hostnames', error: 'Error: cloudflare 503' }])
    expect(calls).toEqual([{ tenantId: H.id, domains: [tenantDomain] }])
    // Nothing was deleted.
    expect(await domainRows()).toEqual([tenantDomain, shellDomain].sort())
    expect(await tenantRow(H)).toBe(1)
    expect(await rowsLeft(H)).toMatchObject({ members: 1, spaces: 1, pages: 1, custom_domains: 2 })
    expect(await queuedObjects(H), 'no storage object was queued ahead of the external step').toEqual([])

    failing = false
    const second = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [H.id], log: quiet })
    expect(second.failed).toEqual([])
    expect(second.swept).toEqual([H.id])
    expect(calls.map((c) => c.domains)).toEqual([[tenantDomain], [tenantDomain]])
    expect(await tenantRow(H)).toBe(0)
    expect(await domainRows()).toEqual([])
  }, 180_000)

  it('with no hook registered (self-host) the sweep needs no external step', async () => {
    resetRemovalSweepHooks()
    const G = fixture('hg')
    await seed(G, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 2 })
    await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status) VALUES (${G.id}, ${`g-${tenantDomain}`}, 'tokrmsweepg', 'verified')`
    const r = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [G.id], log: quiet })
    expect(r.failed).toEqual([])
    expect(r.swept).toEqual([G.id])
  }, 120_000)
})

// A removal only ends the subscription at the end of the paid period, so a yearly plan may still be
// running. The sweep cancels it in Stripe first, records that once, and removes nothing if the call fails.
describe('subscription cancellation', () => {
  afterAll(() => resetRemovalSweepHooks())
  const ledger = async (f: Fixture) => (await admin<{ seq: string }[]>`
    SELECT seq FROM operator_audit_log WHERE target = ${`tenant:${f.id}`} AND action = ${REMOVAL_BILLING_ENDED_ACTION}`).length
  const withSubscription = async (f: Fixture) => {
    await seed(f, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 2 })
    await admin`UPDATE tenants SET stripe_customer_id = ${`cus_${f.slug}`}, stripe_subscription_id = ${`sub_${f.slug}`} WHERE id = ${f.id}`
  }

  it('removes nothing when the call fails, then completes on the next pass', async () => {
    const B = fixture('bl')
    await withSubscription(B)
    const calls: string[] = []
    let failing = true
    registerRemovalSweepHooks({ endSubscription: async (tenantId, subId) => {
      calls.push(`${tenantId}:${subId}`)
      if (failing) throw new Error('stripe 503')
      return 'ended'
    } })
    const first = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [B.id], log: quiet })
    expect(first.failed).toEqual([{ tenantId: B.id, step: 'billing', error: 'Error: stripe 503' }])
    expect(first.swept).toEqual([])
    expect(await tenantRow(B), 'nothing removed while the subscription may still bill').toBe(1)
    expect(await rowsLeft(B)).toMatchObject({ members: 1, spaces: 1, pages: 1 })
    expect(await queuedObjects(B)).toEqual([])
    expect(await ledger(B)).toBe(0)

    failing = false
    const second = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [B.id], log: quiet })
    expect(second.failed).toEqual([])
    expect(second.swept).toEqual([B.id])
    expect(calls).toEqual([`${B.id}:sub_${B.slug}`, `${B.id}:sub_${B.slug}`])
    expect(await ledger(B), 'recorded on the operator ledger').toBe(1)
    await expectRemoved(B, 'B after its billing was ended')
  }, 180_000)

  it('writes the ledger entry once on retry after a crash', async () => {
    const C = fixture('bc')
    await withSubscription(C)
    let calls = 0
    registerRemovalSweepHooks({ endSubscription: async () => { calls++; return 'ended' } })
    const crash = (_t: string, step: RemovalStep) => { if (step === 'billing') throw new Error('simulated crash after billing') }
    const first = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [C.id], log: quiet, afterStep: crash })
    expect(first.swept).toEqual([])
    expect(await ledger(C)).toBe(1)
    const second = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [C.id], log: quiet })
    expect(second.swept).toEqual([C.id])
    expect(calls, 'call should be repeated').toBe(2)
    expect(await ledger(C), 'never twice').toBe(1)
  }, 180_000)

  it('skips subscriptions that already ended and workspaces without one', async () => {
    const D = fixture('bd')
    await withSubscription(D)
    const E = fixture('be')
    await seed(E, { daysAgo: WORKSPACE_REMOVAL_GRACE_DAYS + 2 })
    const seen: string[] = []
    registerRemovalSweepHooks({ endSubscription: async (tenantId) => { seen.push(tenantId); return 'already_ended' } })
    const r = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [D.id, E.id], log: quiet })
    expect(r.failed).toEqual([])
    expect(r.swept.sort()).toEqual([D.id, E.id].sort())
    expect(seen, 'only the workspace with a subscription').toEqual([D.id])
    expect(await ledger(D)).toBe(0)
  }, 180_000)
})
