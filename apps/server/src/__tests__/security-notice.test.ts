// For each trigger: one notice, none when the action fails, and a queueing failure never fails the action.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import type { EmailMessage } from '@wikistead/hooks'
import { registerEmailDriver, registerEmailDriverResolver } from '@wikistead/hooks'
import { drainEmailOutbox } from '../email/outbox.js'
import '../email/security-builder.js'
import { hashPassword, verifyPassword } from '../auth/password-hash.js'
import { totpCode, generateTotpSecret } from '../auth/totp.js'
import { startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { mintPasswordReset } from '../auth/password-reset.js'
import { createSession, establishMemberSession, SESSION_COOKIE } from '../auth/session.js'
import { linkMemberIdentity, unlinkMemberIdentity } from '../auth/member-identities.js'
import { noticeSecurityChange } from '../email/security-notice.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36'
const PASSWORD = 'correct horse battery staple orchid'
const NEXT_PASSWORD = 'another horse battery staple orchid'

let pt: PrivateTenant
let TENANT = ''
let app: FastifyInstance
let db: TenantDb
let sent: EmailMessage[] = []
const logs: string[] = []
const fallback = { send: async (m: EmailMessage) => { sent.push(m) } }

const ME = 'dev-user'
let MY_EMAIL = ''
const OTHER = `secnotice-other-${STAMP}`
const OTHER_EMAIL = `secnotice-other-${STAMP}@x.test`

/** This tenant's queued notices of a class. */
const queued = async (cls: string, sub = ME) => admin<{ id: string; to_address: string | null; device_label: string | null }[]>`
  SELECT id, to_address, device_label FROM email_outbox WHERE tenant_id = ${TENANT} AND member_sub = ${sub} AND class = ${cls}`
/** Notices wait out a short collapse window. This makes them due now. */
const drain = async () => {
  await admin`UPDATE email_outbox SET next_attempt_at = now() WHERE tenant_id = ${TENANT}`
  await drainEmailOutbox({ fallback, log: (m) => logs.push(m), batch: 100 })
  return sent
}
const WEB = () => ({ host: pt.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'user-agent': UA })
const BEARER = () => ({ ...pt.H, 'user-agent': UA })

// Makes the INSERT fail for this tenant, to check the action still succeeds without a notice.
const breakQueue = async () => {
  await admin.unsafe(`CREATE OR REPLACE FUNCTION secnotice_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.tenant_id = '${TENANT}' THEN RAISE EXCEPTION 'secnotice: injected outbox failure'; END IF; RETURN NEW; END $$`)
  await admin.unsafe('DROP TRIGGER IF EXISTS secnotice_fail ON email_outbox')
  await admin.unsafe('CREATE TRIGGER secnotice_fail BEFORE INSERT ON email_outbox FOR EACH ROW EXECUTE FUNCTION secnotice_fail()')
}
const mendQueue = async () => {
  await admin.unsafe('DROP TRIGGER IF EXISTS secnotice_fail ON email_outbox')
  await admin.unsafe('DROP FUNCTION IF EXISTS secnotice_fail()')
}

const setPassword = async (sub: string, email: string, password = PASSWORD) => admin`
  INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
  VALUES (${TENANT}, ${sub}, ${email}, ${await hashPassword(password)})
  ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`

/** Every rendered part of a message, for the no-secret checks. */
const everything = (m: EmailMessage) => [m.subject, m.text, m.html, JSON.stringify(m.headers ?? {})].join('\n')

beforeAll(async () => {
  pt = await privateTenant(admin, 'tsecnotice')
  TENANT = pt.id
  MY_EMAIL = `dev-user@${pt.slug}.test`
  db = await acquireTenantDb({ id: TENANT, slug: pt.slug, plan: 'business', isolation: 'logical' } as Tenant)
  app = await buildApp(); await app.ready()
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${OTHER}, ${OTHER_EMAIL}, 'member')
              ON CONFLICT (tenant_id, sub) DO UPDATE SET email = EXCLUDED.email, deactivated_at = NULL`
  await writeTuples(fgaClient, [{ user: `user:${OTHER}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
}, 180_000)

beforeEach(async () => {
  sent = []; logs.length = 0
  await mendQueue()
  await admin`DELETE FROM email_outbox WHERE tenant_id = ${TENANT}`
  await admin`UPDATE members SET locale = NULL, deactivated_at = NULL WHERE tenant_id = ${TENANT}`
  await admin`UPDATE members SET email = ${MY_EMAIL} WHERE tenant_id = ${TENANT} AND sub = ${ME}`
  await admin`UPDATE members SET email = ${OTHER_EMAIL} WHERE tenant_id = ${TENANT} AND sub = ${OTHER}`
  await admin`DELETE FROM member_factors WHERE tenant_id = ${TENANT}`
  await setPassword(ME, MY_EMAIL)
  for (const sub of [ME, OTHER]) {
    await app.valkey.del(`rl:local:change:${TENANT}:${sub}`, `factor:try:${TENANT}:${sub}`, `factor:lock:${TENANT}:${sub}`).catch(() => {})
  }
  registerEmailDriverResolver(() => null)
  // @ts-expect-error deliberate reset of the boot-time slot
  registerEmailDriver(null)
})

afterAll(async () => {
  await mendQueue().catch(() => {})
  await deleteTuples(fgaClient, [{ user: `user:${OTHER}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
  await db.release()
  await pt.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('the password changes', () => {
  const change = (current = PASSWORD) => app.inject({
    method: 'POST', url: '/auth/local/password', headers: BEARER(),
    payload: JSON.stringify({ currentPassword: current, newPassword: NEXT_PASSWORD }),
  })

  it('sends one mail with what happened, when and which browser, and no secrets', async () => {
    const res = await change()
    expect(res.statusCode, res.body).toBe(204)
    const rows = await queued('password_changed')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.device_label).toBe('Chrome · macOS')
    const mail = (await drain()).filter((m) => m.to === MY_EMAIL)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.subject).toContain('Your password was changed')
    expect(mail[0]!.text).toContain('Browser: Chrome · macOS')
    expect(mail[0]!.text).toMatch(/When: .+\(UTC\)/)
    expect(mail[0]!.text).toContain('Account settings → Security')
    const all = everything(mail[0]!)
    for (const secret of [PASSWORD, NEXT_PASSWORD]) expect(all).not.toContain(secret)
    // No link that acts on GET: no anchor, and no URL in the text part (the HTML only links the logo).
    expect(mail[0]!.html, 'no anchor').not.toMatch(/<a\s/i)
    expect(mail[0]!.text, 'no URL in the text part').not.toMatch(/https?:\/\//)
    expect(mail[0]!.headers?.['List-Unsubscribe'], 'security notices have no unsubscribe').toBeUndefined()
  }, 60_000)

  it('sends nothing when the change is refused (wrong current password)', async () => {
    const res = await change('not the password')
    expect(res.statusCode).toBe(403)
    expect(await queued('password_changed')).toHaveLength(0)
  }, 60_000)

  it('still changes the password when the notice cannot be queued', async () => {
    await breakQueue()
    const res = await change()
    expect(res.statusCode, res.body).toBe(204)
    await mendQueue()
    const [cred] = await admin<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = ${ME}`
    expect(await verifyPassword(NEXT_PASSWORD, cred!.password_hash), 'the change committed').toBe(true)
    expect(await queued('password_changed')).toHaveLength(0)
  }, 60_000)

  it('two changes inside the window collapse into one notice', async () => {
    expect((await change()).statusCode).toBe(204)
    await setPassword(ME, MY_EMAIL)
    expect((await change()).statusCode).toBe(204)
    expect(await queued('password_changed')).toHaveLength(1)
  }, 60_000)

  it("is written in the recipient's language", async () => {
    await admin`UPDATE members SET locale = 'ja' WHERE tenant_id = ${TENANT} AND sub = ${ME}`
    expect((await change()).statusCode).toBe(204)
    const mail = (await drain()).filter((m) => m.to === MY_EMAIL)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.subject).toContain('パスワードが変更されました')
    expect(mail[0]!.text).toContain('日時：')
    expect(mail[0]!.text).toContain('ブラウザ：Chrome · macOS')
    expect(mail[0]!.text).toContain('［アカウント設定］→［セキュリティ］')
    expect(mail[0]!.text).toMatch(/\d{4}年\d{1,2}月\d{1,2}日/)
  }, 60_000)
})

describe('the password is reset', () => {
  const reset = (token: string) => app.inject({
    method: 'POST', url: '/auth/local/reset', headers: WEB(), payload: JSON.stringify({ token, password: NEXT_PASSWORD }),
  })

  it('a completed reset sends one mail and a dead link sends none', async () => {
    expect((await reset('not-a-token')).statusCode).toBe(404)
    expect(await queued('password_reset')).toHaveLength(0)
    const minted = await mintPasswordReset(db, { plan: 'business' }, MY_EMAIL)
    expect(minted).not.toBeNull()
    expect((await reset(minted!.token)).statusCode).toBe(204)
    const mail = (await drain()).filter((m) => m.to === MY_EMAIL)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.subject).toContain('Your password was reset')
    expect(everything(mail[0]!), 'the reset token is not in the notice').not.toContain(minted!.token)
  }, 60_000)

  it('still resets when the notice cannot be queued', async () => {
    const minted = await mintPasswordReset(db, { plan: 'business' }, MY_EMAIL)
    await breakQueue()
    expect((await reset(minted!.token)).statusCode).toBe(204)
    await mendQueue()
    const [cred] = await admin<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = ${ME}`
    expect(await verifyPassword(NEXT_PASSWORD, cred!.password_hash)).toBe(true)
  }, 60_000)
})

describe('second factors', () => {
  it('adding one through the route sends a mail with the browser, and removing it sends another', async () => {
    const start = await app.inject({ method: 'POST', url: '/me/factors/totp', headers: BEARER(), payload: '{}' })
    expect(start.statusCode, start.body).toBe(201)
    const { factorId, secret } = start.json<{ factorId: string; secret: string }>()
    const confirm = await app.inject({
      method: 'POST', url: `/me/factors/${factorId}/confirm`, headers: BEARER(), payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(confirm.statusCode, confirm.body).toBe(200)
    expect(await queued('factor_added')).toHaveLength(1)
    const added = (await drain()).filter((m) => m.to === MY_EMAIL)
    expect(added).toHaveLength(1)
    expect(added[0]!.subject).toContain('Two-factor authentication was added')
    expect(everything(added[0]!), 'the TOTP secret is not in the notice').not.toContain(secret)

    sent = []
    const removed = await app.inject({
      method: 'DELETE', url: `/me/factors/${factorId}?code=${totpCode(secret, Date.now() + 30_000)}`, headers: { ...pt.AUTH, 'user-agent': UA },
    })
    expect(removed.statusCode, removed.body).toBe(204)
    const mail = (await drain()).filter((m) => m.to === MY_EMAIL)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.subject).toContain('Two-factor authentication was removed')
  }, 60_000)

  it('sends nothing when an unconfirmed enrolment is removed', async () => {
    const start = await app.inject({ method: 'POST', url: '/me/factors/totp', headers: BEARER(), payload: '{}' })
    const { factorId } = start.json<{ factorId: string }>()
    const res = await app.inject({ method: 'DELETE', url: `/me/factors/${factorId}`, headers: pt.AUTH })
    expect(res.statusCode, res.body).toBe(204)
    expect(await queued('factor_removed')).toHaveLength(0)
  }, 60_000)

  it('a wrong confirmation code adds nothing and sends nothing', async () => {
    const start = await app.inject({ method: 'POST', url: '/me/factors/totp', headers: BEARER(), payload: '{}' })
    const { factorId } = start.json<{ factorId: string }>()
    const res = await app.inject({ method: 'POST', url: `/me/factors/${factorId}/confirm`, headers: BEARER(), payload: JSON.stringify({ code: '000000' }) })
    expect(res.statusCode).toBe(400)
    expect(await queued('factor_added')).toHaveLength(0)
  }, 60_000)

  it("an administrator's reset tells the member it was an administrator, with no browser line", async () => {
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: OTHER, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    const res = await app.inject({ method: 'DELETE', url: `/members/${OTHER}/factors`, headers: pt.AUTH })
    expect(res.statusCode, res.body).toBe(200)
    const mail = (await drain()).filter((m) => m.to === OTHER_EMAIL)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.subject).toContain('An administrator reset two-factor authentication')
    expect(mail[0]!.text).not.toContain('Browser:')
    expect(sent.filter((m) => m.to === MY_EMAIL), 'the administrator is not the one told').toHaveLength(0)
  }, 60_000)

  it('a helper caller that says skip sends nothing', async () => {
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: OTHER, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    expect(await queued('factor_added', OTHER)).toHaveLength(0)
  }, 60_000)
})

describe('an administrator removes the password sign-in', () => {
  it('tells the member, even when they held no factor', async () => {
    await setPassword(OTHER, OTHER_EMAIL)
    // Another sign-in method, so the removal is allowed (`memberHasAnotherWayIn`).
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                VALUES (${TENANT}, 'platform', ${`secnotice-ext-${STAMP}`}, ${OTHER}) ON CONFLICT DO NOTHING`
    try {
      const res = await app.inject({ method: 'DELETE', url: `/members/${OTHER}/password-setup`, headers: pt.AUTH })
      expect(res.statusCode, res.body).toBe(200)
      const mail = (await drain()).filter((m) => m.to === OTHER_EMAIL)
      expect(mail).toHaveLength(1)
      expect(mail[0]!.subject).toContain('An administrator removed password sign-in')
    } finally {
      await admin`DELETE FROM member_identities WHERE tenant_id = ${TENANT} AND member_sub = ${OTHER}`
    }
  }, 60_000)
})

describe('other sessions are signed out', () => {
  const signOutOthers = (sid: string) => app.inject({
    method: 'POST', url: '/me/sessions/sign-out-others',
    headers: { host: pt.H.host, 'sec-fetch-site': 'same-origin', 'user-agent': UA, cookie: `${SESSION_COOKIE}=${sid}` },
  })

  it('sends one mail when other sessions were signed out, and none when there were none', async () => {
    const mine = await createSession(app.valkey, { tenantId: TENANT, sub: ME, door: 'local' })
    expect((await signOutOthers(mine)).statusCode).toBe(204)
    expect(await queued('other_sessions_signed_out'), 'nothing else was signed in').toHaveLength(0)
    await createSession(app.valkey, { tenantId: TENANT, sub: ME, door: 'local' })
    expect((await signOutOthers(mine)).statusCode).toBe(204)
    const mail = (await drain()).filter((m) => m.to === MY_EMAIL)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.subject).toContain('Your other sessions were signed out')
    expect(everything(mail[0]!), 'no session id').not.toContain(mine)
  }, 60_000)
})

describe('sign-in identities are linked and unlinked', () => {
  it('linking and unlinking each send one mail, and a replayed link sends none', async () => {
    const ext = `secnotice-link-${STAMP}`
    await linkMemberIdentity(db, TENANT, 'platform', ext, OTHER, { send: true, device: 'Firefox · Linux' })
    await linkMemberIdentity(db, TENANT, 'platform', ext, OTHER, { send: true, device: 'Firefox · Linux' })
    expect(await queued('identity_linked', OTHER)).toHaveLength(1)
    await db.tx((tx) => unlinkMemberIdentity(tx, TENANT, 'platform', OTHER, { send: true, device: 'Firefox · Linux' }))
    const mail = (await drain()).filter((m) => m.to === OTHER_EMAIL)
    expect(mail.map((m) => m.subject).sort()).toEqual([
      expect.stringContaining('A new sign-in method was linked'),
      expect.stringContaining('A sign-in method was unlinked'),
    ].sort())
    expect(mail[0]!.text).toContain('Browser: Firefox · Linux')
  }, 60_000)

  it('an unlink that rolls back announces nothing', async () => {
    const ext = `secnotice-rb-${STAMP}`
    await linkMemberIdentity(db, TENANT, 'platform', ext, OTHER, { skip: 'test fixture' })
    await expect(db.tx(async (tx) => {
      await unlinkMemberIdentity(tx, TENANT, 'platform', OTHER, { send: true })
      throw new Error('secnotice: roll back')
    })).rejects.toThrow('roll back')
    expect(await queued('identity_unlinked', OTHER)).toHaveLength(0)
    await admin`DELETE FROM member_identities WHERE tenant_id = ${TENANT} AND member_sub = ${OTHER}`
  }, 60_000)
})

describe('the sign-in address changes', () => {
  const OIDC = `secnotice-oidc-${STAMP}`
  const OLD = `secnotice-old-${STAMP}@x.test`
  const NEW = `secnotice-new-${STAMP}@x.test`
  const seatTenant = () => ({ id: TENANT, plan: 'business', seatQuantity: null })
  const signIn = (email: string | null) => establishMemberSession({ db, fga: fgaClient, valkey: app.valkey }, seatTenant(), { sub: OIDC, email })

  beforeAll(async () => {
    await writeTuples(fgaClient, [{ user: `user:${OIDC}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
  })
  afterAll(async () => {
    await deleteTuples(fgaClient, [{ user: `user:${OIDC}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
  })
  beforeEach(async () => {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${OIDC}, ${OLD}, 'member')
                ON CONFLICT (tenant_id, sub) DO UPDATE SET email = EXCLUDED.email, deactivated_at = NULL`
  })

  it('notifies the old address once and not the new one', async () => {
    await signIn(NEW)
    const rows = await queued('email_changed', OIDC)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.to_address).toBe(OLD)
    const mail = await drain()
    expect(mail.filter((m) => m.to === OLD)).toHaveLength(1)
    expect(mail.filter((m) => m.to === NEW), 'never the new address').toHaveLength(0)
    expect(everything(mail.find((m) => m.to === OLD)!), 'the new address is not disclosed to the old one').not.toContain(NEW)
  }, 60_000)

  it('a first address, a case-only change and an address going empty send nothing', async () => {
    await admin`UPDATE members SET email = NULL WHERE tenant_id = ${TENANT} AND sub = ${OIDC}`
    await signIn(OLD)
    await signIn(OLD.toUpperCase())
    await signIn(null)
    expect(await queued('email_changed', OIDC)).toHaveLength(0)
  }, 60_000)

  it('two concurrent sign-ins that change the address queue one notice', async () => {
    await Promise.all([signIn(NEW), signIn(NEW)])
    expect(await queued('email_changed', OIDC)).toHaveLength(1)
  }, 60_000)

  it('is still sent after the member row is gone and to a deactivated member', async () => {
    await signIn(NEW)
    await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${TENANT} AND sub = ${OIDC}`
    expect((await drain()).filter((m) => m.to === OLD), 'a suspended member is still told').toHaveLength(1)
    sent = []
    await admin`UPDATE members SET email = ${OLD}, deactivated_at = NULL WHERE tenant_id = ${TENANT} AND sub = ${OIDC}`
    await signIn(NEW)
    await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${OIDC}`
    expect((await drain()).filter((m) => m.to === OLD), 'the recipient is fixed in the row').toHaveLength(1)
  }, 60_000)
})

describe('the queue itself', () => {
  it('does not deliver another tenant\'s notice to a member with the same sub', async () => {
    // Same sub in a tenant that does not hold it: the drain looks up the recipient in the row's tenant.
    const other = await privateTenant(admin, 'tsecnoticeb')
    try {
      await admin`DELETE FROM members WHERE tenant_id = ${other.id} AND sub = ${OTHER}`
      await noticeSecurityChange(null, { tenantId: other.id, memberSub: OTHER, class: 'password_changed' })
      await admin`UPDATE email_outbox SET next_attempt_at = now() WHERE tenant_id = ${other.id}`
      await drainEmailOutbox({ fallback, log: (m) => logs.push(m), batch: 100 })
      expect(sent.filter((m) => m.to === OTHER_EMAIL)).toHaveLength(0)
    } finally {
      await admin`DELETE FROM email_outbox WHERE tenant_id = ${other.id}`
      await other.dispose()
    }
  }, 60_000)

  it('allows an address only on email_changed and deletes it after 24 hours', async () => {
    await expect(admin`INSERT INTO email_outbox (tenant_id, member_sub, class, to_address) VALUES (${TENANT}, ${ME}, 'password_changed', 'x@x.test')`)
      .rejects.toThrow(/to_address_class_check/)
    await admin`INSERT INTO email_outbox (tenant_id, member_sub, class, to_address, next_attempt_at, created_at)
                VALUES (${TENANT}, ${ME}, 'email_changed', 'stale@x.test', now() + interval '1 hour', now() - interval '25 hours')`
    await drainEmailOutbox({ fallback, log: (m) => logs.push(m), batch: 100 })
    expect(await queued('email_changed')).toHaveLength(0)
    expect(sent.filter((m) => m.to === 'stale@x.test')).toHaveLength(0)
  }, 60_000)
})
