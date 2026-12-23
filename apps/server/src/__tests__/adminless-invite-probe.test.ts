import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { createInvite, acceptInvite } from '../auth/invites.js'
import { acceptLocalWithCode, closeTestValkey } from './helpers/invite-address-code.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const TENANT = `tnoadmin_${STAMP}`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let db: TenantDb
const cleanup: { user: string; relation: string; object: string }[] = []

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${TENANT}, ${TENANT}, 'business', 'logical')`
  db = await acquireTenantDb(asTenant(TENANT))
}, 120_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanup).catch(() => {})
  await admin`DELETE FROM local_credentials WHERE member_sub IN (SELECT sub FROM members WHERE tenant_id = ${TENANT})`.catch(() => {})
  await admin`DELETE FROM invites WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await closeTestValkey()
  await db.release(); await admin.end(); await pool.end()
}, 120_000)

const memberCount = async (): Promise<number> =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM members WHERE tenant_id = ${TENANT}`)[0]!.n)

describe('an invite in a tenant with no seated admin', () => {
  it('issues and accepts an invite, seating the first member as admin', async () => {
    expect(await memberCount(), 'nobody is seated yet').toBe(0)

    // `invitedBy` is an operator. `invites.invited_by` has no FK to members.
    const operator = `operator:cli-${STAMP}`
    const inv = await createInvite(db, {
      tenantId: TENANT, plan: 'business', seatQuantity: null, invitedBy: operator,
      email: `first-${STAMP}@e2e.test`, role: 'admin',
    })
    expect(inv.token, 'an invite exists to accept').toBeTruthy()

    const sub = `wc0000ffff_first-${STAMP}` // IdP-style sub, minted internally like a real callback
    const seated = await acceptInvite(
      { db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, inv.token,
      { sub, email: `first-${STAMP}@e2e.test`, name: 'First Admin', emailVerified: true },
      { subMintedInternally: true },
    )
    expect(seated, 'acceptance completes with no admin in the tenant').toBe(true)
    expect(await memberCount(), 'and exactly one person is now seated').toBe(1)

    const [row] = await admin<{ role: string }[]>`SELECT role FROM members WHERE tenant_id = ${TENANT}`
    expect(row?.role, 'seated with the role the invite carried').toBe('admin')
    cleanup.push({ user: `user:${sub}`, relation: 'admin', object: `tenant:${TENANT}` })
    // Read the tuple: `check()` throws for `admin`, which has no capability alias.
    const { tuples } = await fgaClient.read({ user: `user:${sub}`, object: `tenant:${TENANT}` })
    expect(
      (tuples ?? []).map((t) => t.key?.relation),
      'and the admin tuple was written',
    ).toContain('admin')
  }, 180_000)

  it('a password invite is refused at issue time until password sign-in is enabled', async () => {
    // The refusal happens at issue, so password sign-in must be enabled first.
    const email = `local-${STAMP}@e2e.test`
    await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`
    await expect(
      createInvite(db, { tenantId: TENANT, plan: 'business', seatQuantity: null, invitedBy: `operator:cli-${STAMP}`, email, role: 'admin', kind: 'local' }),
      'a password invite is refused while password sign-in is off',
    ).rejects.toThrow(/password sign-in is off/)

    await admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, true)
                ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = true`
    const inv = await createInvite(db, {
      tenantId: TENANT, plan: 'business', seatQuantity: null, invitedBy: `operator:cli-${STAMP}`, email, role: 'admin', kind: 'local',
    })
    const on = await acceptLocalWithCode({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, inv.token, 'probe-noadmin-passphrase')
    expect(on.ok, 'and works once the tenant offers it').toBe(true)
    if (on.ok) cleanup.push({ user: `user:${on.sub}`, relation: 'admin', object: `tenant:${TENANT}` })
  }, 180_000)

  it('sso_required blocks only password invites, and only with a working IdP', async () => {
    // OIDC invites are never blocked, and without a working connection the setting does not apply.
    await admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled, sso_required) VALUES (${TENANT}, true, true)
                ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = true, sso_required = true`
    const mkLocal = (who: string) => createInvite(db, {
      tenantId: TENANT, plan: 'business', seatQuantity: null, invitedBy: 'operator:x', email: `${who}-${STAMP}@e2e.test`, role: 'admin', kind: 'local',
    })
    try {
      const lapsed = await mkLocal('lapse')
      expect(lapsed.token, 'no working IdP, so the invite is allowed').toBeTruthy()

      const connId = randomUUID()
      await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled)
                  VALUES (${connId}, ${TENANT}, 'https://idp.e2e.test', 'probe-noadmin', 'https://x.e2e.test/cb', true)`
      try {
        await expect(mkLocal('sso'), 'with a working IdP the password invite is refused')
          .rejects.toMatchObject({ code: 'sso_required' })
        const viaIdp = await createInvite(db, {
          tenantId: TENANT, plan: 'business', seatQuantity: null, invitedBy: 'operator:x', email: `oidc-${STAMP}@e2e.test`, role: 'admin',
        })
        expect(viaIdp.token, 'an OIDC invite is still allowed').toBeTruthy()
      } finally {
        await admin`DELETE FROM tenant_oidc WHERE id = ${connId}`
      }
    } finally {
      await admin`UPDATE tenant_login_prefs SET sso_required = false WHERE tenant_id = ${TENANT}`
    }
  }, 180_000)
})
