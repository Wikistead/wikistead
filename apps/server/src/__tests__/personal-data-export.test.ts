// Boundaries: only the person can request and download (other members, workspaces, guests and API keys
// are refused), unreadable pages and others' comments are left out, no secrets are included, and the
// expiry sweep removes file and row.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.setConfig({ testTimeout: 60_000 })
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import * as Y from 'yjs'
import { createHash } from 'node:crypto'
import { unzipSync, strFromU8 } from 'fflate'
import { fgaClient } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { createApiKey } from '../routes/api-keys.js'
import { createSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { createPageComment, memberCommentActor } from '../routes/comments.js'
import { acquireTenantDb, registry } from '../db/index.js'
import { eraseMember } from '../auth/account-erasure.js'
import { drainStoragePurgeOutbox, graceDaysFor, NO_GRACE_KINDS, STORAGE_PURGE_KINDS } from '../storage/purge-outbox.js'
import { drainDataExports, sweepExpiredDataExports, dataExportObjectName, type DataExportDeps } from '../export/personal-data-job.js'
import { drainEmailOutbox } from '../email/outbox.js'
import type { EmailMessage } from '@wikistead/hooks'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const PASSWORD = 'correct horse battery staple'
const TOTP_SECRET_MARK = `TOTPSECRETEXPORT${STAMP}`

let app: FastifyInstance
let valkey: IORedis
let A: PrivateTenant, B: PrivateTenant

const asTenant = (p: PrivateTenant): Tenant => ({ id: p.id, slug: p.slug, plan: 'business', isolation: 'logical', seatQuantity: null })
interface Person { sub: string; identifier: string; name: string }
const person = (n: string): Person => ({ sub: `wlocal_dataexp-${n}-${STAMP}`, identifier: `dataexp-p-${n}-${STAMP}@mail.test`, name: `Person ${n} ${STAMP}` })
// P requests. C is a colleague who comments on P's page and tries to read P's file. P is also a member of B.
const P = person('p'), C = person('c')

const deps = (): DataExportDeps => ({ fga: fgaClient, valkey, storage: app.storageDriver })

async function enrol(t: PrivateTenant, p: Person): Promise<void> {
  const db = await acquireTenantDb(asTenant(t))
  try {
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: t.id, plan: 'business', seatQuantity: null }, { sub: p.sub, email: p.identifier, name: p.name }, 'member', 'invite', 'local'))
    await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                 VALUES (${t.id}, ${p.sub}, ${`${t.slug}-${p.identifier}`}, ${await hashPassword(PASSWORD)})`
  } finally { await db.release() }
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'].join(';') : String(res.headers['set-cookie'] ?? '')
  const m = raw.match(new RegExp(`${SESSION_COOKIE}=[^;]+`))
  if (!m) throw new Error('no session cookie in response')
  return m[0]
}
async function signIn(t: PrivateTenant, p: Person): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/local/login', headers: { host: t.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, payload: { identifier: `${t.slug}-${p.identifier}`, password: PASSWORD } })
  expect(res.statusCode, `password sign-in: ${res.body}`).toBe(200)
  return cookieOf(res)
}
const call = (t: PrivateTenant, method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) =>
  app.inject({ method, url, headers: { host: t.H.host, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, payload: body === undefined ? undefined : JSON.stringify(body) })
const clearLockout = async (t: PrivateTenant, sub: string) => { await valkey.del(`factor:try:${t.id}:${sub}`, `factor:lock:${t.id}:${sub}`) }
const rows = (t: PrivateTenant, sub: string) =>
  admin<{ id: string; status: string; object_name: string | null; expires_at: Date | null }[]>`
    SELECT id, status, object_name, expires_at FROM member_data_exports WHERE tenant_id = ${t.id} AND member_sub = ${sub} ORDER BY created_at`

const draftYdoc = (text: string): Buffer => {
  const doc = new Y.Doc()
  doc.getText('content').insert(0, text)
  return Buffer.from(Y.encodeStateAsUpdate(doc))
}
const archiveOf = (res: { rawPayload: Buffer }) => unzipSync(new Uint8Array(res.rawPayload))
const textOf = (z: Record<string, Uint8Array>) => Object.entries(z).map(([k, v]) => `${k}\n${strFromU8(v)}`).join('\n')

const sent: EmailMessage[] = []
const fallback = { send: async (m: EmailMessage) => { sent.push(m) } }

let publishedId = '', draftId = '', lostId = '', commentOnLostId = ''
let apiKeyPlain = '', apiKeyHash = '', passwordHash = ''

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  valkey = new IORedis(TEST_VALKEY_URL)
  A = await privateTenant(admin, 'tdataexpa')
  B = await privateTenant(admin, 'tdataexpb')
  await enrol(A, P); await enrol(A, C); await enrol(B, P)

  const db = await acquireTenantDb(asTenant(A))
  try {
    // P's own space: P owns it, so P can view everything P puts there.
    const own = await createSpace(db, fgaClient, { tenantId: A.id, userId: P.sub, name: `dataexp-own-${STAMP}`, plan: 'business', personal: true })
    const pub = await createPage(db, fgaClient, app.searchDriver, { tenantId: A.id, spaceId: own.id, userId: P.sub, title: 'Published note' })
    publishedId = pub.id
    await db.sql`UPDATE pages SET published_at = now(), published_md = ${'# Published note\n\nHello **world** [link](https://example.org)'} WHERE id = ${publishedId}`
    const dr = await createPage(db, fgaClient, app.searchDriver, { tenantId: A.id, spaceId: own.id, userId: P.sub, title: 'Private draft' })
    draftId = dr.id
    await db.sql`UPDATE pages SET ydoc = ${draftYdoc('unpublished draft text')} WHERE id = ${draftId}`

    // A page P created in a space P has no access to now (dev-user's): "created but can no longer read".
    const shared = await createSpace(db, fgaClient, { tenantId: A.id, userId: 'dev-user', name: `dataexp-shared-${STAMP}`, plan: 'business' })
    const [lost] = await admin<{ id: string }[]>`
      INSERT INTO pages (tenant_id, space_id, title, created_by, updated_by, published_at, published_md)
      VALUES (${A.id}, ${shared.id}, ${'Lost access page'}, ${P.sub}, ${P.sub}, now(), ${'REVOKED PAGE BODY'}) RETURNING id`
    lostId = lost!.id

    // Comments. P's own on a viewable page (kept), P's on the lost page (dropped), and C's on P's page (dropped).
    await createPageComment({ db, fga: fgaClient }, { tenantId: A.id, pageId: publishedId, actor: memberCommentActor(P.sub), body: 'P comment on own page' })
    const [thread] = await admin<{ id: string }[]>`INSERT INTO comment_threads (tenant_id, page_id, kind, created_by) VALUES (${A.id}, ${lostId}, 'page', ${P.sub}) RETURNING id`
    await admin`INSERT INTO comments (tenant_id, thread_id, body, author_sub) VALUES (${A.id}, ${thread!.id}, ${'P comment on lost page'}, ${P.sub})`
    commentOnLostId = thread!.id
    const [t2] = await admin<{ id: string }[]>`INSERT INTO comment_threads (tenant_id, page_id, kind, created_by) VALUES (${A.id}, ${publishedId}, 'page', ${C.sub}) RETURNING id`
    await admin`INSERT INTO comments (tenant_id, thread_id, body, author_sub) VALUES (${A.id}, ${t2!.id}, ${'C COMMENT ON P PAGE'}, ${C.sub})`

    // Secrets that must never be exported: a TOTP factor with a recognisable secret, and an API key.
    const [factor] = await admin<{ id: string }[]>`
      INSERT INTO member_factors (tenant_id, member_sub, kind, label, confirmed_at) VALUES (${A.id}, ${P.sub}, 'totp', 'work phone', now()) RETURNING id`
    await admin`INSERT INTO member_totp_secrets (factor_id, tenant_id, secret_enc) VALUES (${factor!.id}, ${A.id}, ${TOTP_SECRET_MARK})`
    apiKeyPlain = (await createApiKey(db, { tenantId: A.id, plan: 'business', ownerUserId: P.sub, name: 'key', scope: 'write' })).plaintext
    apiKeyHash = createHash('sha256').update(apiKeyPlain).digest('hex')
    const [cred] = await admin<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE tenant_id = ${A.id} AND member_sub = ${P.sub}`
    passwordHash = cred!.password_hash
  } finally { await db.release() }
}, 90_000)

afterAll(async () => {
  for (const t of [A, B]) {
    for (const r of await admin<{ object_name: string | null }[]>`SELECT object_name FROM member_data_exports WHERE tenant_id = ${t.id}`) {
      if (r.object_name) await app.storageDriver.deleteObject(r.object_name).catch(() => {})
    }
    await admin`DELETE FROM member_data_exports WHERE tenant_id = ${t.id}`.catch(() => {})
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${t.id}`.catch(() => {})
    registry.forget(t as never)
  }
  for (const t of [A, B]) await t.dispose().catch(() => {})
  await valkey.quit(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('only the person can request their export', () => {
  it('answers a session alone or a wrong password with 401 reauth_required and queues nothing', async () => {
    await clearLockout(A, P.sub)
    const cookie = await signIn(A, P)
    const bare = await call(A, 'POST', '/me/data-export', { cookie }, {})
    expect(bare.statusCode).toBe(401)
    expect(bare.json().code).toBe('reauth_required')
    const wrong = await call(A, 'POST', '/me/data-export', { cookie }, { password: 'not the password' })
    expect(wrong.statusCode).toBe(401)
    expect(await rows(A, P.sub)).toHaveLength(0)
  })

  it("an administrator, a guest and an API key cannot request, nor name someone else's account", async () => {
    await clearLockout(A, 'dev-user')
    // The administrator names P everywhere a subject could go. The route ignores them all.
    const asAdmin = await call(A, 'POST', `/me/data-export?sub=${encodeURIComponent(P.sub)}`, { authorization: A.AUTH.authorization }, { sub: P.sub, member: P.sub, memberSub: P.sub, password: PASSWORD })
    expect(asAdmin.statusCode).toBe(401)
    expect(await rows(A, P.sub)).toHaveLength(0)
    expect(await rows(A, 'dev-user')).toHaveLength(0)

    const guest = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 600 }, {
      tenantId: A.id, shareLinkId: '00000000-0000-0000-0000-000000000001', resource: { type: 'page', id: publishedId },
      capability: 'edit', anonId: 'anon:000000000001',
    })
    for (const [method, url] of [['GET', '/me/data-export'], ['POST', '/me/data-export'], ['GET', '/me/data-export/download']] as const) {
      const r = await call(A, method, url, { authorization: `Bearer ${guest}` }, method === 'POST' ? { password: PASSWORD } : undefined)
      expect(r.statusCode, `guest ${method} ${url}`).toBe(401)
    }
    // P's own API key with P's own password: still refused. An API key cannot export personal data.
    for (const [method, url] of [['GET', '/me/data-export'], ['POST', '/me/data-export'], ['GET', '/me/data-export/download']] as const) {
      const r = await call(A, method, `/v1${url}`, { authorization: `Bearer ${apiKeyPlain}` }, method === 'POST' ? { password: PASSWORD } : undefined)
      expect(r.statusCode, `api key ${method} ${url}`).toBe(403)
      expect(r.json().code).toBe('session_only')
    }
    expect(await rows(A, P.sub)).toHaveLength(0)
  })
})

describe('the export, its mail and its download', () => {
  let cookieP = '', cookieC = '', cookieB = '', exportId = ''

  it('answers 202 with one pending row and then 409 to a second ask while it is pending', async () => {
    await clearLockout(A, P.sub)
    cookieP = await signIn(A, P); cookieC = await signIn(A, C); cookieB = await signIn(B, P)
    const res = await call(A, 'POST', '/me/data-export', { cookie: cookieP }, { password: PASSWORD })
    expect(res.statusCode, res.body).toBe(202)
    expect(res.json().export.status).toBe('pending')
    const again = await call(A, 'POST', '/me/data-export', { cookie: cookieP }, { password: PASSWORD })
    expect(again.statusCode).toBe(409)
    expect(again.json().code).toBe('export_pending')
    const r = await rows(A, P.sub)
    expect(r).toHaveLength(1)
    expect(r[0]!.status).toBe('pending')
    exportId = r[0]!.id
    // Pending is not downloadable.
    expect((await call(A, 'GET', '/me/data-export/download', { cookie: cookieP })).statusCode).toBe(404)
  })

  it('the job builds it under its own prefix and mails a link to Settings', async () => {
    expect(await drainDataExports(deps())).toBeGreaterThanOrEqual(1)
    const [row] = await rows(A, P.sub)
    expect(row!.status).toBe('ready')
    expect(row!.object_name).toBe(dataExportObjectName(A.id, exportId))
    expect(row!.object_name!.startsWith(`${A.id}/data-exports/`)).toBe(true)
    const days = (row!.expires_at!.getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.9); expect(days).toBeLessThanOrEqual(7.001)
    await app.storageDriver.headObject(row!.object_name!) // exists in the store

    sent.length = 0
    await admin`UPDATE email_outbox SET next_attempt_at = now() WHERE tenant_id = ${A.id}`
    await drainEmailOutbox({ fallback, batch: 200 })
    const mail = sent.find((m) => m.to === P.identifier)
    expect(mail, 'a mail went to the person').toBeDefined()
    expect(mail!.text).toContain('/settings/account/data')
    // The mail carries no file and no token: so it cannot be used to open the archive.
    expect(mail!.text).not.toMatch(/token=|\.zip/)
  })

  it('the person downloads profile, contributions and Markdown', async () => {
    const res = await call(A, 'GET', '/me/data-export/download', { cookie: cookieP })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('application/zip')
    expect(String(res.headers['content-disposition'])).toContain('attachment')
    expect(String(res.headers['content-disposition']), 'the web client reads filename*').toMatch(/filename\*=UTF-8''my-data-.*\.zip/)
    const z = archiveOf(res)
    const names = Object.keys(z)
    expect(names).toContain('profile.json'); expect(names).toContain('contributions.json')
    const profile = JSON.parse(strFromU8(z['profile.json']!))
    expect(profile.member.email).toBe(P.identifier)
    expect(profile.signInMethods.password).not.toBeNull()
    expect(profile.signInMethods.secondFactors.map((f: { kind: string }) => f.kind)).toEqual(['totp'])
    expect(profile.apiKeys.map((k: { name: string }) => k.name)).toContain('key')
    expect(Array.isArray(profile.sessions)).toBe(true)
    expect(profile.sessions.length).toBeGreaterThan(0)

    const contributions = JSON.parse(strFromU8(z['contributions.json']!))
    expect(contributions.pages.map((p: { id: string }) => p.id).sort()).toEqual([publishedId, draftId].sort())
    // Pages as Markdown: the published text, and the creator's own draft text.
    const mdFiles = Object.entries(z).filter(([k]) => k.endsWith('index.md'))
    const md = mdFiles.map(([, v]) => strFromU8(v)).join('\n---\n')
    expect(md).toContain('# Published note')
    expect(md).toContain('Hello **world** [link](https://example.org)')
    expect(md).toContain('unpublished draft text')
    // Comments with the page title.
    expect(contributions.comments).toHaveLength(1)
    expect(contributions.comments[0]).toMatchObject({ body: 'P comment on own page', pageId: publishedId, pageTitle: 'Published note' })
  })

  it('pages the person created but can no longer read are not in the archive', async () => {
    const res = await call(A, 'GET', '/me/data-export/download', { cookie: cookieP })
    const all = textOf(archiveOf(res))
    expect(all).not.toContain('REVOKED PAGE BODY')
    expect(all).not.toContain('Lost access page')
    expect(all).not.toContain(lostId)
    // ...nor a comment the person wrote on that page.
    expect(all).not.toContain('P comment on lost page')
    expect(commentOnLostId).not.toBe('')
  })

  it("other people's comments, names and emails are not in the archive", async () => {
    const all = textOf(archiveOf(await call(A, 'GET', '/me/data-export/download', { cookie: cookieP })))
    expect(all).not.toContain('C COMMENT ON P PAGE')
    expect(all).not.toContain(C.sub)
    expect(all).not.toContain(C.identifier)
    expect(all).not.toContain(C.name)
    expect(all).not.toContain('dev-user')
  })

  it('exports no password hash, TOTP secret, API key or hash', async () => {
    const all = textOf(archiveOf(await call(A, 'GET', '/me/data-export/download', { cookie: cookieP })))
    for (const [what, secret] of [['password hash', passwordHash], ['TOTP secret', TOTP_SECRET_MARK], ['API key', apiKeyPlain], ['API key hash', apiKeyHash], ['password', PASSWORD]] as const) {
      expect(secret.length, `${what} is a real value`).toBeGreaterThan(8)
      expect(all, what).not.toContain(secret)
    }
    expect(all).not.toMatch(/password_hash|key_hash|secret_enc/i)
    // The session handle names a live session: it is not exported either.
    expect(JSON.parse(strFromU8(archiveOf(await call(A, 'GET', '/me/data-export/download', { cookie: cookieP }))['profile.json']!)).sessions[0]).not.toHaveProperty('id')
  })

  it('another member of the workspace cannot download it (404), nor see its state', async () => {
    const dl = await call(A, 'GET', '/me/data-export/download', { cookie: cookieC })
    expect(dl.statusCode).toBe(404)
    // The state is the caller's own: C has none. Names in the query or headers change nothing.
    const st = await call(A, 'GET', `/me/data-export?sub=${encodeURIComponent(P.sub)}&id=${exportId}`, { cookie: cookieC })
    expect(st.statusCode).toBe(200)
    expect(st.json().export).toBeNull()
    const spoof = await call(A, 'GET', `/me/data-export/download?sub=${encodeURIComponent(P.sub)}&id=${exportId}`, { cookie: cookieC })
    expect(spoof.statusCode).toBe(404)
    // An administrator is no different.
    expect((await call(A, 'GET', '/me/data-export/download', { authorization: A.AUTH.authorization })).statusCode).toBe(404)
  })

  it('the same subject in another workspace gets 404', async () => {
    const dl = await call(B, 'GET', '/me/data-export/download', { cookie: cookieB })
    expect(dl.statusCode).toBe(404)
    expect((await call(B, 'GET', '/me/data-export', { cookie: cookieB })).json().export).toBeNull()
    // A session minted in A is not valid in workspace B either.
    const crossed = await call(B, 'GET', '/me/data-export/download', { cookie: cookieP })
    expect([401, 404]).toContain(crossed.statusCode)
    // ...and B has no row of its own.
    expect(await rows(B, P.sub)).toHaveLength(0)
  })

  it('a file past its expiry is 404 at once, before the sweep has run', async () => {
    const [row] = await rows(A, P.sub)
    await admin`UPDATE member_data_exports SET expires_at = now() - interval '1 minute' WHERE id = ${row!.id}`
    expect((await call(A, 'GET', '/me/data-export/download', { cookie: cookieP })).statusCode).toBe(404)
    expect((await call(A, 'GET', '/me/data-export', { cookie: cookieP })).json().export).toBeNull()
  })

  it('the expiry sweep deletes the stored file and the row', async () => {
    const [row] = await rows(A, P.sub)
    const name = row!.object_name!
    await app.storageDriver.headObject(name) // still there
    expect(await sweepExpiredDataExports()).toBeGreaterThanOrEqual(1)
    await drainStoragePurgeOutbox(app.storageDriver) // the sweep queued it with no grace
    await expect(app.storageDriver.headObject(name), 'the object is gone from storage').rejects.toBeDefined()
    expect(await rows(A, P.sub)).toHaveLength(0)
  })

  it('allows a fresh export once the old one is gone, retiring the previous file', async () => {
    await clearLockout(A, P.sub)
    expect((await call(A, 'POST', '/me/data-export', { cookie: cookieP }, { password: PASSWORD })).statusCode).toBe(202)
    await drainDataExports(deps())
    const first = (await rows(A, P.sub)).find((r) => r.status === 'ready')!
    expect((await call(A, 'POST', '/me/data-export', { cookie: cookieP }, { password: PASSWORD })).statusCode).toBe(202)
    await drainDataExports(deps())
    const after = await rows(A, P.sub)
    const old = after.find((r) => r.id === first.id)!
    expect(old.expires_at!.getTime(), 'the earlier file is retired when the new one lands').toBeLessThanOrEqual(Date.now() + 1000)
    expect(after.filter((r) => r.status === 'ready' && r.expires_at!.getTime() > Date.now() + 86_400_000)).toHaveLength(1)
    await sweepExpiredDataExports()
    await drainStoragePurgeOutbox(app.storageDriver)
    await expect(app.storageDriver.headObject(first.object_name!)).rejects.toBeDefined()
  })
})

// The export leaves with the person: removeMemberInTx deletes the row in the same transaction as the
// membership and queues the zip for purge with no grace.
describe('the export leaves with the person', () => {
  const E = person('e'), F = person('f')
  const seed = async (sub: string, tag: string) => {
    const id = `dataexp-leave-${tag}-${STAMP}`
    const name = dataExportObjectName(A.id, id)
    await app.storageDriver.putObject(name, new Uint8Array([80, 75, 5, 6, ...new Array(18).fill(0)]), 'application/zip')
    await admin`INSERT INTO member_data_exports (id, tenant_id, member_sub, status, object_name, size_bytes, ready_at, expires_at)
                VALUES (${id}, ${A.id}, ${sub}, 'ready', ${name}, 22, now(), now() + interval '7 days')`
    return { id, name }
  }
  const purgeRows = (name: string) => admin<{ kind: string; created_at: Date }[]>`SELECT kind, created_at FROM storage_purge_outbox WHERE s3_key = ${name}`

  beforeAll(async () => { await enrol(A, E); await enrol(A, F) })

  it("leaving deletes rows and zip at once, leaving a colleague\'s export untouched", async () => {
    const mine = await seed(E.sub, 'leave'), theirs = await seed(C.sub, 'colleague')
    await admin`INSERT INTO member_data_exports (tenant_id, member_sub) VALUES (${A.id}, ${E.sub})` // a pending one: no object, goes all the same
    const cookie = await signIn(A, E)
    expect((await call(A, 'POST', '/me/leave', { cookie })).statusCode).toBe(204)
    expect(await rows(A, E.sub), 'every export row of the person is gone').toHaveLength(0)
    expect((await purgeRows(mine.name)).map((r) => r.kind)).toEqual(['data_export'])
    expect(await purgeRows(theirs.name)).toHaveLength(0)
    expect(await drainStoragePurgeOutbox(app.storageDriver)).toBeGreaterThanOrEqual(1)
    await expect(app.storageDriver.headObject(mine.name), 'no 14 day wait for personal data').rejects.toBeDefined()
    expect(await purgeRows(mine.name)).toHaveLength(0)
    await app.storageDriver.headObject(theirs.name) // the colleague's file is still there
    await admin`DELETE FROM member_data_exports WHERE id = ${theirs.id}`
    await app.storageDriver.deleteObject(theirs.name)
  })

  it('an erasure deletes the row and queues the zip for purge', async () => {
    const mine = await seed(F.sub, 'erase')
    const db = await acquireTenantDb(asTenant(A))
    try { await eraseMember(db, { fga: fgaClient, valkey, searchDriver: app.searchDriver }, asTenant(A), F.sub) } finally { await db.release() }
    expect(await rows(A, F.sub)).toHaveLength(0)
    expect((await purgeRows(mine.name)).map((r) => r.kind)).toEqual(['data_export'])
    await drainStoragePurgeOutbox(app.storageDriver)
    await expect(app.storageDriver.headObject(mine.name)).rejects.toBeDefined()
  })

  it('the grace is per kind, and data_export has none', () => {
    expect(STORAGE_PURGE_KINDS).toContain('data_export')
    expect(graceDaysFor('data_export')).toBe(0)
    expect(NO_GRACE_KINDS).toEqual(['data_export'])
    for (const k of STORAGE_PURGE_KINDS.filter((k) => k !== 'data_export')) expect(graceDaysFor(k), k).toBeGreaterThan(0)
  })
})
