// Walks the documented recovery through the real routes: rescue admin, exemptions, password, sign-in.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { createLocalAdmin } from '../scripts/local-admin.js'
import { acceptLocalInvite } from '../auth/invites.js'
import { establishMemberSession, SESSION_COOKIE } from '../auth/session.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `tlockoutresc-${STAMP}`
const HOST = `${SLUG}.localhost`
const H = { host: HOST, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }

let app: FastifyInstance
let tenant: PrivateTenant
let db: TenantDb

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = await privateTenant(admin, SLUG)
  db = await acquireTenantDb({ id: tenant.id, slug: tenant.slug, plan: 'business', isolation: 'logical' } as never)
  // SSO required and enforced (a federated connection exists), with no exemptions yet.
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled)
              VALUES (${`tlockoutresc-conn-${STAMP}`}, ${tenant.id}, 'https://idp.tlockoutresc.test', 'c', ${`https://${HOST}/auth/callback`}, TRUE)`
  await admin`INSERT INTO tenant_login_prefs (tenant_id, sso_required, local_login_enabled)
              VALUES (${tenant.id}, TRUE, TRUE)
              ON CONFLICT (tenant_id) DO UPDATE SET sso_required = TRUE, local_login_enabled = TRUE`
}, 60_000)

afterAll(async () => {
  await db?.release()
  await tenant?.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 60_000)

// No content-type: some calls have no body, and Fastify rejects an empty JSON body.
const sessionHeaders = (sid: string) => ({ host: HOST, 'sec-fetch-site': 'same-origin', cookie: `${SESSION_COOKIE}=${sid}` })

describe('SSO lockout recovery', () => {
  it('recovers a stranded member through a rescue admin, exemptions and a new password', async () => {
    // A member with no way to sign in, as after a connection is deleted or re-keyed.
    const strandedSub = `tlockoutresc-stranded-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${strandedSub}, ${`${strandedSub}@tlockoutresc.test`}, 'member')`
    // Membership comes from OpenFGA, so the tuple is needed for login to work.
    await writeTuples(fgaClient, [{ user: `user:${strandedSub}`, relation: 'member', object: `tenant:${tenant.id}` }])

    // Step 1: an operator creates an administrator at a new address on the existing tenant (no --create).
    const result = await createLocalAdmin(admin, { slug: SLUG, email: `rescue-${STAMP}@tlockoutresc.test`, origin: `https://${HOST}` })
    expect(result.steppedOverStance, 'invite should bypass the SSO requirement').toBe(true)
    const token = new URL(result.inviteUrl).searchParams.get('token')!
    const tenantRef = { id: tenant.id, plan: 'business', seatQuantity: null }
    const outcome = await acceptLocalInvite({ db, fga: fgaClient }, tenantRef, token, 'rescue-admin-passphrase!')
    // Accept through the route, which also needs a session that survives the SSO requirement.
    expect(outcome.ok, 'invite should be accepted').toBe(true)
    if (!outcome.ok) return
    const rescueSub = outcome.sub
    const rescueSid = await establishMemberSession(
      { db, fga: fgaClient, valkey: app.valkey, searchDriver: app.searchDriver },
      tenantRef, { sub: rescueSub },
      { localIdentity: true, door: outcome.operatorIssued ? 'operator' : 'local' },
    )
    const rescueHeaders = sessionHeaders(rescueSid)

    try {
      // Step 2: the rescue admin exempts themselves, or they cannot sign in again after this session.
      const exemptSelf = await app.inject({ method: 'PUT', url: `/admin/sso-exemptions/${rescueSub}`, headers: rescueHeaders })
      expect(exemptSelf.statusCode, exemptSelf.body).toBe(204)

      // Step 3: exempt the stranded member.
      const exemptMember = await app.inject({ method: 'PUT', url: `/admin/sso-exemptions/${strandedSub}`, headers: rescueHeaders })
      expect(exemptMember.statusCode, exemptMember.body).toBe(204)

      // Step 4: issue a password, which works only because step 3 exempted the member.
      const minted = await app.inject({ method: 'POST', url: `/members/${strandedSub}/password-setup`, headers: rescueHeaders })
      expect(minted.statusCode, minted.body).toBe(201)
      const setupToken = new URL(minted.json().setupUrl).searchParams.get('token')!
      const NEW_PASSWORD = 'stranded-member-new-passphrase!'
      const completed = await app.inject({
        method: 'POST', url: '/auth/local/reset', headers: H,
        payload: { token: setupToken, password: NEW_PASSWORD },
      })
      expect(completed.statusCode, completed.body).toBe(204)

      // The member signs in with the new password while SSO stays required for everyone else.
      const [cred] = await admin<{ identifier: string }[]>`
        SELECT identifier FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${strandedSub}`
      const signedIn = await app.inject({
        method: 'POST', url: '/auth/local/login', headers: H,
        payload: { identifier: cred!.identifier, password: NEW_PASSWORD },
      })
      expect(signedIn.statusCode, signedIn.body).toBe(200)
      expect(signedIn.cookies.some((c) => c.name === SESSION_COOKIE), 'the stranded member has a working session again').toBe(true)

      const [stance] = await admin<{ sso_required: boolean }[]>`SELECT sso_required FROM tenant_login_prefs WHERE tenant_id = ${tenant.id}`
      expect(stance!.sso_required, 'sso_required should stay on').toBe(true)
    } finally {
      // Delete both membership tuples: `privateTenant.dispose()` only removes the dev-user row, and
      // tuples for a deleted tenant would affect later runs.
      await deleteTuples(fgaClient, [
        { user: `user:${strandedSub}`, relation: 'member', object: `tenant:${tenant.id}` },
        { user: `user:${rescueSub}`, relation: 'member', object: `tenant:${tenant.id}` },
        { user: `user:${rescueSub}`, relation: 'admin', object: `tenant:${tenant.id}` },
      ]).catch(() => {})
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${tenant.id}`.catch(() => {})
      await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${tenant.id}`.catch(() => {})
      await admin`DELETE FROM invites WHERE tenant_id = ${tenant.id}`.catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub IN (${strandedSub}, ${rescueSub})`.catch(() => {})
    }
  }, 30_000)
})
