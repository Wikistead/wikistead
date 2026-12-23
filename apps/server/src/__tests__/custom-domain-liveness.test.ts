// The sweep runs on the runtime (RLS) pool. `admin` is only for fixture setup and inspection.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import {
  recheckCustomDomains, removeCustomDomain, verifyCustomDomain, recheckIntervalFromEnv,
  startCustomDomainRecheckWorker, DEMOTE_AFTER, GRACE_MS, DEFAULT_RECHECK_MS,
} from '../routes/custom-domains.js'
import { tenantBaseUrl } from '../email/base-url.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `cdlive-${STAMP}`
const DOMAIN = `wiki-${STAMP}.example.test`
const asTenant = (id: string): Tenant => ({ id, slug: SLUG, plan: 'business', isolation: 'logical' }) as Tenant

const INTERVAL_MS = 6 * 60 * 60 * 1000 // the production worker's tick

let tenantId = ''
let db: TenantDb
let token = ''

// The record value is the token. CHALLENGE_PREFIX is part of the record name.
const present = (): ((d: string) => Promise<string[][]>) => async () => [[token]]
const gone = (): ((d: string) => Promise<string[][]>) => async () => { throw new Error('ENOTFOUND') }

// Runs the sweep at the worker's interval from `t0` and reports the tick (if any) that demoted the domain.
async function runTicks(days: number, resolveTxt: ReturnType<typeof gone>, t0 = Date.now()): Promise<{ ticks: number; demotedAtTick: number | null }> {
  const ticks = Math.round((days * 24 * 60 * 60 * 1000) / INTERVAL_MS)
  for (let i = 1; i <= ticks; i++) {
    const r = await recheckCustomDomains({ resolveTxt, now: new Date(t0 + i * INTERVAL_MS) })
    if (r.demoted.includes(DOMAIN)) return { ticks, demotedAtTick: i }
  }
  return { ticks, demotedAtTick: null }
}

const row = async () =>
  (await admin<{ status: string; check_failures: number; last_ok_at: Date | null }[]>`
    SELECT status, check_failures, last_ok_at FROM custom_domains WHERE domain = ${DOMAIN}`)[0]
const mapped = async () =>
  (await admin<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${tenantId}`)[0]?.custom_domain

beforeAll(async () => {
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: `cdlive-admin-${STAMP}` } })
  tenantId = t.tenantId
  db = await acquireTenantDb(asTenant(tenantId))
  token = 'tok' + STAMP
  await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status, verified_at, last_ok_at)
    VALUES (${tenantId}, ${DOMAIN}, ${token}, 'verified', now(), now())`
  await admin`UPDATE tenants SET custom_domain = ${DOMAIN} WHERE id = ${tenantId}`
}, 60_000)

afterEach(async () => {
  await admin`UPDATE custom_domains SET status = 'verified', check_failures = 0, last_checked_at = NULL, verified_at = now(), last_ok_at = now() WHERE domain = ${DOMAIN}`
  await admin`UPDATE tenants SET custom_domain = ${DOMAIN} WHERE id = ${tenantId}`
})

afterAll(async () => {
  await db.release()
  // Remove the whole tenant so later sweeps in other suites do not see a half-deleted one.
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end(); await pool.end()
}, 60_000)

describe('a custom domain that is no longer ours stops deciding link hosts', () => {
  it('sees the tenant through the RLS-enforced runtime pool', async () => {
    const r = await recheckCustomDomains({ resolveTxt: present() })
    expect(r.checked, 'the RLS-scoped read found this tenant\'s verified domain').toBeGreaterThanOrEqual(1)
    expect(r.demoted).not.toContain(DOMAIN)
  }, 60_000)

  it('a live domain survives, resets its failure counter and moves the grace anchor', async () => {
    await admin`UPDATE custom_domains SET check_failures = 2, last_ok_at = now() - interval '10 days' WHERE domain = ${DOMAIN}`
    const before = (await row())!.last_ok_at!
    await recheckCustomDomains({ resolveTxt: present() })
    const after = (await row())!
    expect(after).toMatchObject({ status: 'verified', check_failures: 0 })
    expect(new Date(after.last_ok_at!).getTime(), 'a success is what moves the anchor').toBeGreaterThan(new Date(before).getTime())
  }, 60_000)

  it('demotes once, only after the grace window, over 30 days of ticks', async () => {
    // The grace anchor must not advance on every failed tick, or the window never elapses.
    const t0 = Date.now()
    const { ticks, demotedAtTick } = await runTicks(30, gone(), t0)
    expect(ticks, 'ticks at the production interval').toBe(120)
    expect(demotedAtTick, 'a domain gone for a month does get demoted').not.toBeNull()

    // Demotion waits for both the failure threshold and the grace window.
    const graceTicks = Math.ceil(GRACE_MS / INTERVAL_MS)
    expect(demotedAtTick).toBe(Math.max(DEMOTE_AFTER, graceTicks))
    expect((await row())!.status).toBe('pending')
  }, 120_000)

  it('never demotes during an outage shorter than the grace window', async () => {
    const t0 = Date.now()
    const { ticks, demotedAtTick } = await runTicks(0.75, gone(), t0) // 18h = 3 ticks ≥ DEMOTE_AFTER
    expect(ticks, 'long enough to pass the failure threshold').toBeGreaterThanOrEqual(DEMOTE_AFTER)
    expect(demotedAtTick, 'the window has not elapsed').toBeNull()
    expect((await row())!).toMatchObject({ status: 'verified' })
    expect(await mapped()).toBe(DOMAIN)
  }, 120_000)

  it('resets the failure count and grace anchor on recovery inside the window', async () => {
    const t0 = Date.now()
    await runTicks(0.75, gone(), t0) // three failures, no demotion yet
    await recheckCustomDomains({ resolveTxt: present(), now: new Date(t0 + 4 * INTERVAL_MS) })
    expect((await row())!.check_failures, 'one success wipes the streak').toBe(0)
    // The window restarts, so another 18h of failure still does not demote.
    const later = await runTicks(0.75, gone(), t0 + 4 * INTERVAL_MS)
    expect(later.demotedAtTick).toBeNull()
  }, 120_000)

  it('a sustained failure demotes reversibly, and the canonical URL falls back to the platform', async () => {
    process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.com'
    try {
      expect((await tenantBaseUrl(admin, { id: tenantId, slug: SLUG })).url, 'before: the custom domain wins').toBe(`https://${DOMAIN}`)

      const { demotedAtTick } = await runTicks(3, gone())
      expect(demotedAtTick).not.toBeNull()

      const after = (await row())!
      expect(after.status, 'demoted, not deleted').toBe('pending')
      expect((await admin<{ verification_token: string }[]>`SELECT verification_token FROM custom_domains WHERE domain = ${DOMAIN}`)[0]!.verification_token,
        'the token survives, so Verify works without re-adding').toBe(token)
      expect(await mapped(), 'host→tenant resolution stops pointing at the dead name').toBeNull()
      expect((await tenantBaseUrl(admin, { id: tenantId, slug: SLUG })).url, 'links fall back instead of pointing at a dead host').toBe(`https://${SLUG}.wikistead.example.com`)

        await verifyCustomDomain(db, { tenantId, domain: DOMAIN }, { resolveTxt: present() })
      const restored = (await row())!
      expect(restored.status).toBe('verified')
      expect(restored.check_failures, 'a manual verify re-arms the guard too').toBe(0)
      expect((await tenantBaseUrl(admin, { id: tenantId, slug: SLUG })).url).toBe(`https://${DOMAIN}`)
    } finally {
      delete process.env.WKS_PUBLIC_BASE_URL
    }
  }, 120_000)

  // With two verified domains, tenants.custom_domain must always match the domain tenantBaseUrl picks.
  describe('with two domains, the URL builder and host resolution agree', () => {
    // The sweep reads ORDER BY domain. `zz-` puts the dead domain after the live one, so the live
    // row's success path cannot repair the mapping later in the same tick.
    const SECOND = `zz-alt-${STAMP}.example.test`
    const secondToken = `tok2${STAMP}`
    // The older domain stays live and the mapped one disappears.
    const onlySecondGone = (): ((d: string) => Promise<string[][]>) => async (d: string) => {
      if (d.includes(SECOND)) throw new Error('ENOTFOUND')
      return [[token]]
    }
    beforeAll(async () => {
      // SECOND is verified later than DOMAIN, so both readers pick it.
      await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status, verified_at, last_ok_at)
        VALUES (${tenantId}, ${SECOND}, ${secondToken}, 'verified', now() + interval '1 minute', now())`
      await admin`UPDATE tenants SET custom_domain = ${SECOND} WHERE id = ${tenantId}`
    })
    afterAll(async () => { await admin`DELETE FROM custom_domains WHERE domain = ${SECOND}`.catch(() => {}) })
    afterEach(async () => {
      await admin`UPDATE custom_domains SET status = 'verified', check_failures = 0, auto_demoted_at = NULL, last_ok_at = now() WHERE domain = ${SECOND}`
      await admin`UPDATE tenants SET custom_domain = ${SECOND} WHERE id = ${tenantId}`
    })

    it('moves the mapping to the other verified domain when the mapped one is demoted', async () => {
      process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.com'
      try {
        const t0 = Date.now()
        let hit: string[] = []
        for (let i = 1; i <= 8 && !hit.includes(SECOND); i++) {
          hit = (await recheckCustomDomains({ resolveTxt: onlySecondGone(), now: new Date(t0 + i * INTERVAL_MS) })).demoted
        }
        expect(hit, 'the dead one is demoted').toContain(SECOND)
        expect(await mapped(), 'the mapping follows to the surviving verified domain').toBe(DOMAIN)
        expect((await tenantBaseUrl(admin, { id: tenantId, slug: SLUG })).url, 'the URL builder picks the same domain')
          .toBe(`https://${DOMAIN}`)
      } finally {
        delete process.env.WKS_PUBLIC_BASE_URL
      }
    }, 120_000)

    it('moves the mapping to the other verified domain when the mapped one is removed', async () => {
      process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.com'
      // Do not rely on hook order: the mapping must point at the domain being removed.
      await admin`UPDATE tenants SET custom_domain = ${SECOND} WHERE id = ${tenantId}`
      expect(await mapped()).toBe(SECOND)
      try {
        await removeCustomDomain(db, { tenantId, domain: SECOND })
        expect(await mapped(), 'the mapping follows to the surviving verified domain').toBe(DOMAIN)
        expect((await tenantBaseUrl(admin, { id: tenantId, slug: SLUG })).url).toBe(`https://${DOMAIN}`)
      } finally {
        delete process.env.WKS_PUBLIC_BASE_URL
        await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status, verified_at, last_ok_at)
          VALUES (${tenantId}, ${SECOND}, ${secondToken}, 'verified', now() + interval '1 minute', now())
          ON CONFLICT (tenant_id, domain) DO NOTHING`
      }
    }, 60_000)

    it('clears the mapping when the last verified domain is removed', async () => {
      await admin`UPDATE custom_domains SET status = 'pending' WHERE domain = ${DOMAIN}`
      await admin`UPDATE tenants SET custom_domain = ${SECOND} WHERE id = ${tenantId}`
      try {
        await removeCustomDomain(db, { tenantId, domain: SECOND })
        expect(await mapped(), 'nothing verified is left, so nothing may resolve').toBeNull()
      } finally {
        await admin`UPDATE custom_domains SET status = 'verified' WHERE domain = ${DOMAIN}`
        await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status, verified_at, last_ok_at)
          VALUES (${tenantId}, ${SECOND}, ${secondToken}, 'verified', now() + interval '1 minute', now())
          ON CONFLICT (tenant_id, domain) DO NOTHING`
      }
    }, 60_000)

    it('a mapping that drifted to NULL is repaired by a successful check', async () => {
      await admin`UPDATE tenants SET custom_domain = NULL WHERE id = ${tenantId}`
      await recheckCustomDomains({ resolveTxt: present() })
      expect(await mapped(), 'the mapping is restored').toBe(SECOND)
    }, 60_000)
  })

  describe('the sweep restores only domains it demoted itself', () => {
    it('restores a domain whose record comes back', async () => {
      const t0 = Date.now()
      const { demotedAtTick } = await runTicks(3, gone(), t0)
      expect(demotedAtTick).not.toBeNull()
      expect((await admin<{ auto_demoted_at: Date | null }[]>`SELECT auto_demoted_at FROM custom_domains WHERE domain = ${DOMAIN}`)[0]!.auto_demoted_at,
        'the sweep marks its own demotions').not.toBeNull()

      const r = await recheckCustomDomains({ resolveTxt: present(), now: new Date(t0 + 10 * INTERVAL_MS) })
      expect(r.restored, 'restored after the outage').toContain(DOMAIN)
      const back = (await row())!
      expect(back.status).toBe('verified')
      expect(back.check_failures).toBe(0)
      expect(await mapped()).toBe(DOMAIN)
    }, 120_000)

    it('never auto-verifies a pending domain an admin added', async () => {
      // Verification is an explicit admin action. Auto-verifying would issue an unrequested certificate.
      const typed = `typed-${STAMP}.example.test`
      const typedToken = `tok3${STAMP}`
      await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status) VALUES (${tenantId}, ${typed}, ${typedToken}, 'pending')`
      try {
        const r = await recheckCustomDomains({ resolveTxt: async () => [[typedToken]] })
        expect(r.restored).not.toContain(typed)
        expect((await admin<{ status: string }[]>`SELECT status FROM custom_domains WHERE domain = ${typed}`)[0]!.status).toBe('pending')
      } finally {
        await admin`DELETE FROM custom_domains WHERE domain = ${typed}`.catch(() => {})
      }
    }, 60_000)
  })

  it('does not let a stale sweep demote a domain that was just verified', async () => {
    // TOCTOU: the failure counter is the compare-and-set value. Verify resets it to 0, so the stale
    // write matches no row.
    await admin`UPDATE custom_domains SET check_failures = ${DEMOTE_AFTER - 1}, last_ok_at = now() - interval '30 days' WHERE domain = ${DOMAIN}`
    // Hold the sweep inside its DNS probe: read done, write not yet issued.
    let releaseProbe = (): void => {}
    const probed = new Promise<void>((r) => { releaseProbe = r })
    const held = new Promise<void>((r) => { void probed.then(r) })
    const stale = recheckCustomDomains({
      resolveTxt: async () => { releaseProbe(); await held; await new Promise((r) => setTimeout(r, 50)); throw new Error('ENOTFOUND') },
    })
    await probed
    await verifyCustomDomain(db, { tenantId, domain: DOMAIN }, { resolveTxt: present() })
    const r = await stale
    expect(r.demoted, 'the stale demotion is discarded').not.toContain(DOMAIN)
    expect((await row())!.status).toBe('verified')
    expect(await mapped()).toBe(DOMAIN)
  }, 60_000)

  it('does not demote an already-demoted domain again', async () => {
    const t0 = Date.now()
    const first = await runTicks(3, gone(), t0)
    expect(first.demotedAtTick).not.toBeNull()
    // Every sweep write is conditional on status = 'verified'.
    const settled = (await row())!.check_failures
    const again = await recheckCustomDomains({ resolveTxt: gone(), now: new Date(t0 + 30 * INTERVAL_MS) })
    expect(again.demoted, 'the second pass has nothing to demote').not.toContain(DOMAIN)
    expect((await row())!.check_failures, 'no further failures counted').toBe(settled)
  }, 120_000)
})

// An empty env value must not parse as 0 (off), and "6h" must not reach setInterval(NaN).
describe('re-check interval parsing', () => {
  it('keeps the default for empty, missing or invalid values', () => {
    expect(recheckIntervalFromEnv(undefined)).toBe(DEFAULT_RECHECK_MS)
    expect(recheckIntervalFromEnv(''), 'empty does not mean off').toBe(DEFAULT_RECHECK_MS)
    expect(recheckIntervalFromEnv('   ')).toBe(DEFAULT_RECHECK_MS)
    expect(recheckIntervalFromEnv('6h'), 'invalid value ignored').toBe(DEFAULT_RECHECK_MS)
    expect(recheckIntervalFromEnv('900000')).toBe(900_000)
    expect(recheckIntervalFromEnv('0'), 'explicit 0 disables').toBe(0)
  })

  it('warns when the worker is disabled and schedules nothing', () => {
    const warn = console.warn
    const said: unknown[] = []
    console.warn = (...a: unknown[]) => { said.push(a[0]) }
    try {
      const stop = startCustomDomainRecheckWorker(0)
      stop()
      expect(said.some((l) => typeof l === 'string' && l.includes('DISABLED')), 'warns').toBe(true)
      startCustomDomainRecheckWorker(Number.NaN)() // setInterval(NaN) would be a hot loop
    } finally {
      console.warn = warn
    }
  })
})
