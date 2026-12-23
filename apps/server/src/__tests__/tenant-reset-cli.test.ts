import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { deleteObjectTuples, fgaClient, writeTuples, readObjectTuples } from '@wikistead/authz'
import { readOperatorChain } from '../audit/operator-ledger.js'
import { resetTenant, tenantResetLockKey } from '../scripts/tenant-reset.js'
import { writeResetManifest } from '../tenant-sweep/write-manifest.js'
import { executeDatabaseSweep } from '../tenant-sweep/execute-database.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_tsweepcl'
const SLUG = 'tsweepcl'
const doomedSpace = 'space_tsweepcl_doomed'
const doomedPage = 'page_tsweepcl_doomed'

async function seedTenant(isolation: 'logical' | 'namespace' = 'logical'): Promise<void> {
  await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', ${isolation})
    ON CONFLICT (slug) DO UPDATE SET isolation = EXCLUDED.isolation`
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${doomedSpace}, ${TENANT}, ${doomedSpace}) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${doomedPage}, ${TENANT}, ${doomedSpace}, 't', ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`
}

afterAll(async () => {
  for (const tbl of ['pages', 'spaces']) await admin.unsafe(`DELETE FROM ${tbl} WHERE tenant_id = '${TENANT}'`).catch(() => {})
  await admin`DELETE FROM tenant_sweep_progress WHERE manifest_id IN (SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT})`.catch(() => {})
  await admin`DELETE FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${doomedSpace}`).catch(() => {})
  await admin.end()
})

describe('resetTenant', () => {
  it('refuses an unknown slug', async () => {
    await expect(resetTenant(admin, { slug: 'no-such-tenant-tsweepcl', confirm: 'no-such-tenant-tsweepcl', operator: 'test' }))
      .rejects.toMatchObject({ code: 'tenant_not_found' })
  })

  it('refuses a confirmation that does not match the slug', async () => {
    await seedTenant()
    await expect(resetTenant(admin, { slug: SLUG, confirm: 'wrong-slug', operator: 'test' }))
      .rejects.toMatchObject({ code: 'wrong_confirmation' })
    // the refusal leaves the page in place
    const stillThere = await admin<{ id: string }[]>`SELECT id FROM pages WHERE id = ${doomedPage}`
    expect(stillThere).toHaveLength(1)
  })

  it('refuses a namespace-isolated tenant', async () => {
    await seedTenant('namespace')
    await expect(resetTenant(admin, { slug: SLUG, confirm: SLUG, operator: 'test' }))
      .rejects.toMatchObject({ code: 'namespace_isolated' })
    const stillThere = await admin<{ id: string }[]>`SELECT id FROM pages WHERE id = ${doomedPage}`
    expect(stillThere, 'should be untouched').toHaveLength(1)
  })

  it('sweeps a logical-isolation tenant end to end and records both operator-ledger entries', async () => {
    await seedTenant('logical')
    const before = (await readOperatorChain(admin)).entries.length

    const result = await resetTenant(admin, { slug: SLUG, confirm: SLUG, operator: 'test-operator' })

    expect(result.doomedSpaceCount).toBe(1)
    expect(result.sweptPageCount).toBe(1)
    expect(result.fullyComplete).toBe(false)

    const remainingPage = await admin<{ id: string }[]>`SELECT id FROM pages WHERE id = ${doomedPage}`
    expect(remainingPage, 'page should be swept').toEqual([])

    const { entries, verdict } = await readOperatorChain(admin)
    expect(verdict.valid, 'ledger should verify').toBe(true)
    expect(entries.length).toBe(before + 2)
    const mine = entries.slice(-2)
    expect(mine.map((e) => e.action)).toEqual(['tenant.reset_started', 'tenant.reset_swept'])
    for (const e of mine) {
      expect(e.actor).toBe('operator:test-operator')
      expect(e.target).toBe(`tenant:${TENANT}`)
    }

    const [progress] = await admin<{ database_done: boolean; fga_done: boolean; search_done: boolean; storage_done: boolean }[]>`
      SELECT database_done, fga_done, search_done, storage_done FROM tenant_sweep_progress WHERE manifest_id = ${result.manifestId}`
    expect(progress).toEqual({ database_done: true, fga_done: true, search_done: true, storage_done: true })
  })

  // The --keep argument through this entry point.
  describe('--keep validation', () => {
    const kept = { space: 'space_tsweepcl_kept', page: 'page_tsweepcl_kept' }
    const doomed2 = { space: 'space_tsweepcl_doomed2', page: 'page_tsweepcl_doomed2' }

    it('keeps the named space\'s row while sweeping its page', async () => {
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', 'logical')
        ON CONFLICT (slug) DO UPDATE SET isolation = 'logical'`
      for (const s of [kept, doomed2]) {
        await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${s.space}, ${TENANT}, ${s.space}) ON CONFLICT (id) DO NOTHING`
        await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${s.page}, ${TENANT}, ${s.space}, 't', ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`
      }

      const result = await resetTenant(admin, { slug: SLUG, confirm: SLUG, keepSlugsOrIds: [kept.space], operator: 'test' })
      expect(result.keptSpaceCount).toBe(1)

      const remainingSpaces = await admin<{ id: string }[]>`SELECT id FROM spaces WHERE tenant_id = ${TENANT}`
      expect(remainingSpaces.map((r) => r.id)).toEqual([kept.space])
      const remainingPages = await admin<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${TENANT}`
      expect(remainingPages, "kept space's page should be swept").toEqual([])
    })

    it('refuses an invalid --keep id before writing anything', async () => {
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', 'logical')
        ON CONFLICT (slug) DO UPDATE SET isolation = 'logical'`
      const real = { space: 'space_tsweepcl_realkeep', page: 'page_tsweepcl_realkeep' }
      await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${real.space}, ${TENANT}, ${real.space}) ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${real.page}, ${TENANT}, ${real.space}, 't', ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`

      // a one-character typo on the real space id
      const typo = real.space.slice(0, -1) + 'X'
      await expect(resetTenant(admin, { slug: SLUG, confirm: SLUG, keepSlugsOrIds: [typo], operator: 'test' }))
        .rejects.toMatchObject({ code: 'invalid_keep_id' })

      const stillThere = await admin<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${real.space}`
      expect(stillThere, 'real space should be untouched').toHaveLength(1)
    })
  })

  // A re-run finishes an interrupted sweep.
  describe('resuming an unfinished sweep', () => {
    const resumeSpace = 'space_tsweepcl_resume'
    const resumePage = 'page_tsweepcl_resume'

    it('resumes the same manifest and finishes the remaining stores', async () => {
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', 'logical')
        ON CONFLICT (slug) DO UPDATE SET isolation = 'logical'`
      await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${resumeSpace}, ${TENANT}, ${resumeSpace}) ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${resumePage}, ${TENANT}, ${resumeSpace}, 't', ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`
      await writeTuples(fgaClient, [{ user: 'user:dev-user', relation: 'manager', object: `space:${resumeSpace}` }])
      const search = new LogicalSearchDriver()
      const storage = new LogicalStorageDriver()
      await search.upsertDoc({ id: resumePage, tenantId: TENANT, spaceId: resumeSpace, title: 't', body: '', viewerUsers: ['user:dev-user'], viewerGroups: [], isPublic: false, updatedAt: Date.now() })

      // Simulate a crash after the database step: write a real manifest and run only that step.
      const { manifestId, doomed } = await writeResetManifest(admin, TENANT, [])
      await executeDatabaseSweep(admin, manifestId, TENANT, doomed)
      const [pageGoneAlready] = await admin<{ id: string }[]>`SELECT id FROM pages WHERE id = ${resumePage}`
      expect(pageGoneAlready, 'database step should be done').toBeUndefined()
      // FGA, search and storage are still live
      expect(await readObjectTuples(fgaClient, `space:${resumeSpace}`), 'FGA should not be swept yet').not.toEqual([])

      const before = await admin<{ id: string }[]>`SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT} AND operation = 'reset'`

      const result = await resetTenant(admin, { slug: SLUG, confirm: SLUG, operator: 'test-resume' })
      expect(result.manifestId, 'same manifest should be resumed').toBe(manifestId)

      // no second manifest was created
      const after = await admin<{ id: string }[]>`SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT} AND operation = 'reset'`
      expect(after.length).toBe(before.length)

      // the remaining three stores actually ran
      expect(await readObjectTuples(fgaClient, `space:${resumeSpace}`), 'FGA should be swept').toEqual([])
      const [progress] = await admin<{ database_done: boolean; fga_done: boolean; search_done: boolean; storage_done: boolean }[]>`
        SELECT database_done, fga_done, search_done, storage_done FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
      expect(progress).toEqual({ database_done: true, fga_done: true, search_done: true, storage_done: true })

      const { entries } = await readOperatorChain(admin)
      expect(entries.some((e) => e.action === 'tenant.reset_resumed' && e.actor === 'operator:test-resume'), 'the ledger records this as a resume, not a fresh start').toBe(true)
    })

    it('refuses to resume with a --keep list unlike the unfinished manifest', async () => {
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', 'logical')
        ON CONFLICT (slug) DO UPDATE SET isolation = 'logical'`
      const somewhereElse = 'space_tsweepcl_mismatch_target'
      await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${somewhereElse}, ${TENANT}, ${somewhereElse}) ON CONFLICT (id) DO NOTHING`
      const [m] = await admin<{ id: string }[]>`
        INSERT INTO tenant_sweep_manifests (tenant_id, operation, keep_space_ids, fga_object_ids, storage_keys, search_document_ids)
        VALUES (${TENANT}, 'reset', ${[somewhereElse]}, ${[]}, ${[]}, ${[]}) RETURNING id`
      await admin`INSERT INTO tenant_sweep_progress (manifest_id, database_done) VALUES (${m.id}, true)`

      // no --keep, unlike the manifest's recorded [somewhereElse]
      await expect(resetTenant(admin, { slug: SLUG, confirm: SLUG, operator: 'test' }))
        .rejects.toMatchObject({ code: 'unfinished_sweep_keep_mismatch' })

      // refused before touching anything
      const stillThere = await admin<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${somewhereElse}`
      expect(stillThere).toHaveLength(1)

      // Clean up the unfinished manifest so later tests in this shared tenant do not resume it.
      await admin`DELETE FROM tenant_sweep_progress WHERE manifest_id = ${m.id}`
      await admin`DELETE FROM tenant_sweep_manifests WHERE id = ${m.id}`
    })

    // The unfinished-sweep query uses a LEFT JOIN so a manifest without a progress row is still found,
    // even though write-manifest.ts inserts both atomically.
    it('treats a manifest with no progress row as unfinished', async () => {
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', 'logical')
        ON CONFLICT (slug) DO UPDATE SET isolation = 'logical'`
      const [m] = await admin<{ id: string }[]>`
        INSERT INTO tenant_sweep_manifests (tenant_id, operation, keep_space_ids, fga_object_ids, storage_keys, search_document_ids)
        VALUES (${TENANT}, 'reset', ${[]}, ${[]}, ${[]}, ${[]}) RETURNING id`
      // no tenant_sweep_progress row

      const before = await admin<{ id: string }[]>`SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT} AND operation = 'reset'`

      const result = await resetTenant(admin, { slug: SLUG, confirm: SLUG, operator: 'test-nojoin' })
      expect(result.manifestId, 'manifest should be resumed').toBe(m.id)

      const after = await admin<{ id: string }[]>`SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT} AND operation = 'reset'`
      expect(after.length, 'no new manifest expected').toBe(before.length)

      const [progress] = await admin<{ database_done: boolean; fga_done: boolean; search_done: boolean; storage_done: boolean }[]>`
        SELECT database_done, fga_done, search_done, storage_done FROM tenant_sweep_progress WHERE manifest_id = ${m.id}`
      expect(progress, 'every step should be done').toEqual({ database_done: true, fga_done: true, search_done: true, storage_done: true })
    })

    // On resume, --keep is compared with the manifest without re-validating against live rows. Otherwise a
    // kept space deleted in between would make the sweep impossible to finish.
    it('resumes with the recorded --keep after that space was deleted', async () => {
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', 'logical')
        ON CONFLICT (slug) DO UPDATE SET isolation = 'logical'`
      const keptButDoomedLater = 'space_tsweepcl_g2_kept'
      const otherDoomed = { space: 'space_tsweepcl_g2_other', page: 'page_tsweepcl_g2_other' }
      await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${keptButDoomedLater}, ${TENANT}, ${keptButDoomedLater}) ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${otherDoomed.space}, ${TENANT}, ${otherDoomed.space}) ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${otherDoomed.page}, ${TENANT}, ${otherDoomed.space}, 't', ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`

      // start a --keep reset and run only the database step
      const { manifestId, doomed } = await writeResetManifest(admin, TENANT, [keptButDoomedLater])
      await executeDatabaseSweep(admin, manifestId, TENANT, doomed)
      const [stillKept] = await admin<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${keptButDoomedLater}`
      expect(stillKept, 'kept space should survive').toBeDefined()

      // delete the kept space by other means
      await admin`DELETE FROM spaces WHERE id = ${keptButDoomedLater}`

      // resuming with the recorded --keep must still succeed
      const result = await resetTenant(admin, { slug: SLUG, confirm: SLUG, keepSlugsOrIds: [keptButDoomedLater], operator: 'test-g2' })
      expect(result.manifestId).toBe(manifestId)

      const [progress] = await admin<{ database_done: boolean; fga_done: boolean; search_done: boolean; storage_done: boolean }[]>`
        SELECT database_done, fga_done, search_done, storage_done FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
      expect(progress, 'sweep should finish').toEqual({ database_done: true, fga_done: true, search_done: true, storage_done: true })
    })
  })

  // Two concurrent resets for one tenant could both pass the unfinished-sweep check. Hold the
  // per-tenant lock on another connection and check that resetTenant waits for it.
  it('blocks on the held per-tenant lock', async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${SLUG}, 'business', 'logical')
      ON CONFLICT (slug) DO UPDATE SET isolation = 'logical'`

    const holder = postgres(process.env.DATABASE_ADMIN_URL!)
    let releaseHolder!: () => void
    const releaseSignal = new Promise<void>((resolve) => { releaseHolder = resolve })
    const holderTx = holder.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${tenantResetLockKey(TENANT)})`
      await releaseSignal
    })

    // Always release the holder in `finally`. Otherwise `holder.end()` hangs on the open transaction
    // and the test times out instead of reporting the failure.
    let settled = false
    try {
      // let the holder acquire the lock first
      await new Promise((r) => setTimeout(r, 100))

      const resetPromise = resetTenant(admin, { slug: SLUG, confirm: SLUG, operator: 'blocked-by-held-lock' })
        .finally(() => { settled = true })
      resetPromise.catch(() => {}) // avoid an unhandled rejection

      await new Promise((r) => setTimeout(r, 300))
      expect(settled, 'resetTenant should still be waiting for the lock').toBe(false)

      releaseHolder()
      await holderTx
      const result = await resetPromise
      expect(settled).toBe(true)
      expect(result.manifestId).toBeDefined()
    } finally {
      releaseHolder() // idempotent
      await holderTx.catch(() => {})
      await holder.end()
    }
  })
})
