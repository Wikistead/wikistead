// `instance_setup` is one global row, so each case deletes it.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { ensureSetupToken, setupState, generateSetupToken, normalizeSetupToken } from '../setup/first-run.js'
import { createLocalAdmin } from '../scripts/local-admin.js'
import { tenantBaseUrl } from '../email/base-url.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const PASSWORD = 'first-run-passphrase-x1'
const ENV_KEYS = ['WKS_SINGLE_TENANT', 'WKS_SINGLE_TENANT_SLUG', 'WKS_TENANT_URL_TEMPLATE', 'WKS_PUBLIC_BASE_URL'] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

let app: FastifyInstance
let n = 0
const madeSlugs: string[] = []
const tuples: { user: string; relation: string; object: string }[] = []

/** A fresh workspace slug for this case, in single-tenant mode. */
function singleMode(): string {
  const slug = `frsetup-${STAMP}-${++n}`
  madeSlugs.push(slug)
  process.env.WKS_SINGLE_TENANT = 'true'
  process.env.WKS_SINGLE_TENANT_SLUG = slug
  delete process.env.WKS_TENANT_URL_TEMPLATE
  return slug
}

// A same-origin browser on a host that names no workspace.
const H = { host: 'wiki.selfhost.test', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
const body = (token: string, over: Record<string, string> = {}) => ({
  token, workspaceName: 'Acme Knowledge', displayName: 'Ada Admin', email: `ada-${STAMP}-${n}@e2e.test`, password: PASSWORD, ...over,
})
const post = (payload: object, headers: Record<string, string> = H) =>
  app.inject({ method: 'POST', url: '/setup', headers, payload })
const status = () => app.inject({ method: 'GET', url: '/setup/status', headers: { host: H.host } })

async function tenantOf(slug: string): Promise<{ id: string } | undefined> {
  return (await admin<{ id: string }[]>`SELECT id FROM tenants WHERE slug = ${slug}`)[0]
}
async function admins(tenantId: string): Promise<{ sub: string; role: string }[]> {
  return admin<{ sub: string; role: string }[]>`SELECT sub, role FROM members WHERE tenant_id = ${tenantId}`
}

/** Drop a workspace and everything that references it (multi-pass, like the private-tenant helper). */
async function dropTenant(slug: string): Promise<void> {
  const t = await tenantOf(slug)
  if (!t) return
  for (const m of await admins(t.id)) {
    tuples.push(
      { user: `user:${m.sub}`, relation: 'admin', object: `tenant:${t.id}` },
      { user: `user:${m.sub}`, relation: 'member', object: `tenant:${t.id}` },
    )
  }
  const tables = (await admin<{ table_name: string }[]>`
    SELECT DISTINCT table_name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name <> 'tenants'`).map((r) => r.table_name)
  for (let pass = 0; pass < 6 && tables.length; pass++) {
    for (const table of [...tables]) {
      try {
        await admin.unsafe(`DELETE FROM ${table} WHERE tenant_id = $1`, [t.id])
        tables.splice(tables.indexOf(table), 1)
      } catch { /* still referenced, so retry on the next pass */ }
    }
  }
  await admin`DELETE FROM tenants WHERE id = ${t.id}`
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
}, 120_000)

beforeEach(async () => {
  await admin`DELETE FROM instance_setup`
  const keys = await app.valkey.keys('rl:setup:*').catch(() => [] as string[])
  if (keys.length) await app.valkey.del(...keys)
})

afterAll(async () => {
  await admin`DELETE FROM instance_setup`.catch(() => {})
  for (const s of madeSlugs) await dropTenant(s).catch(() => {})
  for (const t of tuples) await deleteTuples(fgaClient, [t]).catch(() => {})
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('the setup token', () => {
  it('is 24 Crockford base32 symbols in groups of four and forgives typos', () => {
    const t = generateSetupToken()
    expect(t).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(normalizeSetupToken(t.toLowerCase().replace(/-/g, ' '))).toBe(normalizeSetupToken(t))
    expect(normalizeSetupToken('o0-iI-l1')).toBe('001111')
  })

  it('is stable across boots until setup completes', async () => {
    singleMode()
    const first = await ensureSetupToken()
    expect(first, 'an empty single-workspace instance has a token').toMatch(/^[0-9A-Z-]{29}$/)
    expect(await ensureSetupToken(), 'a second boot reads the same token back').toBe(first)
  })
})

describe('the first-run setup, end to end', () => {
  it('needs the token, creates one admin with the FGA grant, signs in and names the workspace', async () => {
    const slug = singleMode()
    const token = (await ensureSetupToken())!
    expect((await status()).statusCode, 'setup is open on a fresh instance').toBe(200)

    // No token or a wrong token is refused and writes nothing.
    expect((await post(body(''))).statusCode).toBe(403)
    expect((await post(body(generateSetupToken()))).statusCode).toBe(403)
    expect(await tenantOf(slug), 'a refused setup creates no workspace').toBeUndefined()

    // CSRF: a cross-site request, or one with neither header, is refused.
    expect((await post(body(token), { ...H, 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403)
    const noProof: Record<string, string> = { host: H.host, 'content-type': 'application/json' }
    expect((await post(body(token), noProof)).statusCode).toBe(403)

    // A password the policy rejects leaves setup open.
    const weak = await post(body(token, { password: 'short' }))
    expect(weak.statusCode).toBe(400)
    expect(weak.json().code).toBe('weak_password')
    // So does a blocklisted one, with its own code.
    const blocked = await post(body(token, { password: 'password12345678' }))
    expect(blocked.statusCode).toBe(400)
    expect(blocked.json().code).toBe('breached_password')
    const badMail = await post(body(token, { email: 'not-an-address' }))
    expect(badMail.statusCode).toBe(400)
    expect(badMail.json().field).toBe('email')
    expect(await setupState()).toBe('pending')

    // Lower case and spaces instead of dashes are accepted.
    const ok = await post(body(token.toLowerCase().replace(/-/g, ' ')))
    expect(ok.statusCode, ok.body).toBe(201)
    const cookie = ok.cookies.find((c) => c.name === 'wks_sess')
    expect(cookie, 'the new administrator is signed in').toBeTruthy()

    const t = (await tenantOf(slug))!
    const seated = await admins(t.id)
    expect(seated.map((m) => m.role), 'exactly one member, an admin').toEqual(['admin'])
    const { tuples: held } = await fgaClient.read({ user: `user:${seated[0]!.sub}`, object: `tenant:${t.id}` })
    expect((held ?? []).map((x) => x.key?.relation).sort(), 'FGA holds both tuples').toEqual(expect.arrayContaining(['admin', 'member']))

    // The session is a real admin session on the browser's host.
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { host: H.host, cookie: `wks_sess=${cookie!.value}` } })
    expect(me.statusCode, me.body).toBe(200)
    expect(me.json().isAdmin).toBe(true)
    expect(me.json().displayName).toBe('Ada Admin')
    const branding = await app.inject({ method: 'GET', url: '/branding', headers: { host: 'any.other.host' } })
    expect(branding.json().displayName, 'the workspace carries the name typed in the wizard').toBe('Acme Knowledge')

    // Signing in again with the chosen password works.
    const login = await app.inject({ method: 'POST', url: '/auth/local/login', headers: H, payload: { identifier: `ada-${STAMP}-${n}@e2e.test`, password: PASSWORD } })
    expect(login.statusCode, login.body).toBe(200)
  }, 240_000)

  it('closes for good afterwards, with old token, submit and status all 404', async () => {
    const slug = singleMode()
    const token = (await ensureSetupToken())!
    expect((await post(body(token))).statusCode).toBe(201)

    expect((await status()).statusCode).toBe(404)
    expect((await post(body(token, { email: `mallory-${STAMP}@e2e.test` }))).statusCode, 'the used token no longer works').toBe(404)
    expect(await ensureSetupToken(), 'the next boot prints nothing').toBeNull()
    const [row] = await admin<{ token: string | null; completed_at: Date | null; tenant_slug: string }[]>`SELECT token, completed_at, tenant_slug FROM instance_setup`
    expect(row?.token, 'the token is erased in the completing transaction').toBeNull()
    expect(row?.completed_at).toBeTruthy()
    expect(row?.tenant_slug).toBe(slug)

    // Emptying the workspace does not reopen setup because completion is recorded.
    const t = (await tenantOf(slug))!
    for (const m of await admins(t.id)) {
      tuples.push({ user: `user:${m.sub}`, relation: 'admin', object: `tenant:${t.id}` }, { user: `user:${m.sub}`, relation: 'member', object: `tenant:${t.id}` })
    }
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${t.id}`
    await admin`DELETE FROM members WHERE tenant_id = ${t.id}`
    expect(await setupState()).toBe('done')
    expect((await post(body(token))).statusCode).toBe(404)
    expect(await admins(t.id), 'nobody was seated by the late attempt').toEqual([])
  }, 240_000)

  it('two concurrent submits create exactly one administrator', async () => {
    const slug = singleMode()
    const token = (await ensureSetupToken())!
    const [a, b] = await Promise.all([
      post(body(token, { email: `racer-a-${STAMP}@e2e.test`, displayName: 'Racer A' })),
      post(body(token, { email: `racer-b-${STAMP}@e2e.test`, displayName: 'Racer B' })),
    ])
    const codes = [a.statusCode, b.statusCode].sort()
    expect(codes.filter((c) => c === 201), `exactly one winner (${codes})`).toHaveLength(1)
    expect([404, 409], 'the loser is told it is taken or closed').toContain(codes.find((c) => c !== 201))
    const t = (await tenantOf(slug))!
    expect(await admins(t.id), 'one administrator, not two').toHaveLength(1)
  }, 240_000)

  it('a workspace that already has a member counts as set up', async () => {
    const slug = singleMode()
    // The CLI command still works in single-tenant mode and closes browser setup.
    const res = await createLocalAdmin(admin, { slug, email: `cli-${STAMP}@e2e.test`, create: true, by: 'probe', origin: 'https://wiki.selfhost.test' })
    const db = await (await import('../db/index.js')).acquireTenantDb({ id: res.tenantId, slug, plan: 'free', isolation: 'logical' } as never)
    try {
      const { acceptLocalInvite } = await import('../auth/invites.js')
      const accepted = await acceptLocalInvite({ db, fga: fgaClient }, { id: res.tenantId, plan: 'free', seatQuantity: null },
        new URL(res.inviteUrl).searchParams.get('token')!, PASSWORD)
      expect(accepted.ok).toBe(true)
    } finally {
      await db.release()
    }
    expect(await setupState()).toBe('done')
    expect(await ensureSetupToken(), 'no token is minted for an instance that has an admin').toBeNull()
    expect((await status()).statusCode).toBe(404)
    // Even a hand-inserted row cannot create a second admin this way.
    await admin`INSERT INTO instance_setup (id, token) VALUES (TRUE, 'PLANTED')`
    expect((await post(body('PLANTED'))).statusCode).toBe(404)
    expect(await admins(res.tenantId)).toHaveLength(1)
  }, 240_000)

  it('a multi-tenant deployment has no setup endpoint', async () => {
    process.env.WKS_SINGLE_TENANT = 'false'
    await admin`INSERT INTO instance_setup (id, token) VALUES (TRUE, 'MULTI')`
    expect(await setupState()).toBe('unavailable')
    expect(await ensureSetupToken()).toBeNull()
    expect((await app.inject({ method: 'GET', url: '/setup/status', headers: { host: 'acme.localhost' } })).statusCode).toBe(404)
    expect((await post(body('MULTI'), { ...H, host: 'acme.localhost' })).statusCode).toBe(404)
  })

  it('no setup when the deployment excludes password sign-in', async () => {
    singleMode()
    const saved = process.env.LOGIN_METHODS
    process.env.LOGIN_METHODS = 'oidc'
    try {
      expect(await setupState()).toBe('unavailable')
      expect(await ensureSetupToken()).toBeNull()
    } finally {
      if (saved === undefined) delete process.env.LOGIN_METHODS
      else process.env.LOGIN_METHODS = saved
    }
  })
})

describe('the resolver in each mode', () => {
  it("in single mode every host, including other workspaces' domains, reaches the one workspace", async () => {
    const mine = singleMode()
    const other = `frsetupo-${STAMP}`
    madeSlugs.push(other)
    const [m] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, plan) VALUES (${mine}, 'free') RETURNING id`
    const [o] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, plan, custom_domain) VALUES (${other}, 'free', ${`vanity-${STAMP}.example`}) RETURNING id`
    await admin`DELETE FROM tenant_settings WHERE tenant_id IN (${m!.id}, ${o!.id})`
    await admin`INSERT INTO tenant_settings (tenant_id, display_name) VALUES (${m!.id}, 'Mine'), (${o!.id}, 'Other')`

    for (const host of ['wiki.example.com', `${other}.localhost`, `vanity-${STAMP}.example`, '10.0.0.5:8080']) {
      const r = await app.inject({ method: 'GET', url: '/branding', headers: { host } })
      expect(r.statusCode, host).toBe(200)
      expect(r.json().displayName, `${host} → the configured workspace only`).toBe('Mine')
    }

    // Multi-tenant mode (the default) keeps the same rows apart by host.

    process.env.WKS_SINGLE_TENANT = 'false'
    expect((await app.inject({ method: 'GET', url: '/branding', headers: { host: `${mine}.localhost` } })).json().displayName).toBe('Mine')
    expect((await app.inject({ method: 'GET', url: '/branding', headers: { host: `${other}.localhost` } })).json().displayName).toBe('Other')
    expect((await app.inject({ method: 'GET', url: '/branding', headers: { host: `vanity-${STAMP}.example` } })).json().displayName).toBe('Other')
    expect((await app.inject({ method: 'GET', url: '/branding', headers: { host: 'wiki.example.com' } })).statusCode, 'an unknown first label is no workspace').toBe(404)
  })

  it('in single mode the workspace address is WKS_PUBLIC_BASE_URL with no slug prefix', async () => {
    const slug = singleMode()
    process.env.WKS_PUBLIC_BASE_URL = 'https://wiki.example.com'
    const [t] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, plan) VALUES (${slug}, 'free') RETURNING id`
    expect((await tenantBaseUrl(admin, { id: t!.id, slug })).url).toBe('https://wiki.example.com')
    process.env.WKS_SINGLE_TENANT = 'false'
    expect((await tenantBaseUrl(admin, { id: t!.id, slug })).url, 'multi composes as before').toBe(`https://${slug}.wiki.example.com`)
  })
})
