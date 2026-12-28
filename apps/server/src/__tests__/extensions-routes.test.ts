import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { assistantTextHash, INSTALLED_SECTION_TITLE, MACRO_SYNTAX_LIMITS, packageDigest, MERMAID_EXTENSION_ID, type ExtensionManifest } from '@wikistead/extensions'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { pool } from '../db/pool.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { syntaxReferenceFor } from '../routes/mcp.js'
import { extensionMacroNames } from '../mcp/body.js'
import { loadExtensionState } from '../extensions/state.js'
import { acquireTenantDb } from '../db/index.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const c = { sha256Hex: sha, verify: () => true }

let app: FastifyInstance
let A: PrivateTenant
let B: PrivateTenant
const saved = { keys: process.env.EXTENSION_TRUSTED_KEYS, origin: process.env.EXTENSION_FRAME_ORIGIN }

function manifest(over: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    id: 'com.example.charts', version: '1.0.0', name: 'Charts', description: 'Draws charts.', author: 'Example', license: 'MIT',
    apiVersion: 1, capabilities: ['theme'], network: { connectDomains: ['api.example.com'] },
    contributes: { macros: [{ kind: 'fence', names: ['chart'], exportFidelity: 'degrade', syntax: { summary: 'Bar and line charts.', whenToUse: 'For numbers people compare.', bodyFormat: 'One label, value pair per line.', example: 'Jan, 3' }, html: { none: true }, liveRender: 'frame' }] },
    ...over,
  }
}
const pkg = (m: ExtensionManifest, code = `wks.root.textContent = ${JSON.stringify(m.version)}`) => ({
  format: 'wikistead-extension/1', manifest: m, code, signatureKeyId: 'k1',
  signature: sign(null, Buffer.from(packageDigest(m, sha(code), c)), privateKey).toString('base64'),
})
const grantOf = (m: ExtensionManifest) => ({ capabilities: [...m.capabilities], domains: [...(m.network?.connectDomains ?? [])], assistantTextHash: assistantTextHash(m, c) })

const post = (t: PrivateTenant, url: string, body: unknown) => app.inject({ method: 'POST', url, headers: t.H, payload: JSON.stringify(body) })
const install = (t: PrivateTenant, m: ExtensionManifest, approve: unknown = grantOf(m)) => post(t, '/admin/extensions', { package: pkg(m), approve })
const list = (t: PrivateTenant) => app.inject({ method: 'GET', url: '/extensions', headers: t.AUTH })
const code = (t: PrivateTenant, installId: string) => app.inject({ method: 'GET', url: `/extensions/${installId}/code`, headers: t.AUTH })
const installIdOf = async (t: PrivateTenant, id: string) =>
  (await admin<{ install_id: string }[]>`SELECT install_id FROM extension_installs WHERE tenant_id = ${t.id} AND extension_id = ${id}`)[0]?.install_id

beforeAll(async () => {
  process.env.EXTENSION_TRUSTED_KEYS = JSON.stringify({ k1: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })
  process.env.EXTENSION_FRAME_ORIGIN = 'http://{tenant}.usercontent.localhost'
  A = await privateTenant(admin, 'textroutesa')
  B = await privateTenant(admin, 'textroutesb')
  app = await buildApp(); await app.ready()
}, 30_000)

afterEach(async () => {
  resetEntitlementsResolver()
  await admin`DELETE FROM extension_installs WHERE tenant_id IN (${A.id}, ${B.id})`
  await admin`DELETE FROM extension_settings WHERE tenant_id IN (${A.id}, ${B.id})`
  await admin`DELETE FROM extension_revocations WHERE extension_id = 'com.example.charts' OR key_id = 'k1'`
})

afterAll(async () => {
  process.env.EXTENSION_TRUSTED_KEYS = saved.keys
  process.env.EXTENSION_FRAME_ORIGIN = saved.origin
  await app.close(); await A.dispose(); await B.dispose(); await valkey.quit(); await admin.end(); await pool.end()
}, 30_000)

describe('who may install (workspace admins only)', () => {
  it('a member who is not an admin gets 403 on every admin route', async () => {
    await ensureMembers(A.id, ['ext-nonadmin'])
    const sid = await createSession({ tenantId: A.id, sub: 'ext-nonadmin' })
    const H = { host: A.AUTH.host, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json' }
    try {
      for (const [method, url] of [['GET', '/admin/extensions'], ['POST', '/admin/extensions'], ['POST', '/admin/extensions/preview'],
        ['PUT', `/admin/extensions/${MERMAID_EXTENSION_ID}/enabled`], ['DELETE', '/admin/extensions/com.example.charts']] as const) {
        const bodyless = method === 'GET' || method === 'DELETE'
        const { 'content-type': _ct, ...noBody } = H
        const r = await app.inject({ method, url, headers: bodyless ? noBody : H, payload: bodyless ? undefined : JSON.stringify({ package: pkg(manifest()), enabled: false }) })
        expect(r.statusCode, `${method} ${url}`).toBe(403)
      }
    } finally {
      await deleteTuples(fgaClient, memberTuples(A.id, ['ext-nonadmin'])).catch(() => {})
    }
  })
})

describe('install', () => {
  it('installs once the whole ask is approved and refuses an unapproved install', async () => {
    expect((await install(A, manifest(), { ...grantOf(manifest()), domains: [] })).json().code).toBe('grant_required')
    const ok = await install(A, manifest())
    expect(ok.statusCode).toBe(201)
    const l = (await list(A)).json()
    expect(l.installed.map((i: { id: string }) => i.id)).toEqual(['com.example.charts'])
    const [row] = await admin<{ granted_domains: string[] }[]>`SELECT granted_domains FROM extension_installs WHERE tenant_id = ${A.id}`
    expect(row!.granted_domains).toEqual(['api.example.com'])
  })

  it('refuses an untrusted signer and a macro name the platform owns', async () => {
    const r = await post(A, '/admin/extensions', { package: { ...pkg(manifest()), signatureKeyId: 'other' }, approve: grantOf(manifest()) })
    expect(r.json().code).toBe('package_untrusted_key')
    const squat = manifest({ contributes: { macros: [{ ...manifest().contributes.macros![0]!, names: ['mermaid'] }] } })
    expect((await install(A, squat)).json().code).toBe('macro_name_taken')
  })

  it('installs beyond the plan limit are refused and a downgrade keeps existing ones', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, maxInstalledExtensions: 1 }))
    expect((await install(A, manifest())).statusCode).toBe(201)
    const second = manifest({ id: 'com.example.other', contributes: { macros: [{ ...manifest().contributes.macros![0]!, names: ['other'] }] } })
    expect((await install(A, second)).json().code).toBe('extension_limit')
    registerEntitlementsResolver(() => ({ ...UNLIMITED, maxInstalledExtensions: 0 }))
    const id = (await installIdOf(A, 'com.example.charts'))!
    expect((await list(A)).json().installed).toHaveLength(1)
    expect((await code(A, id)).statusCode).toBe(200)
  })
})

describe('the member code route returns the same 404 for every refusal', () => {
  it('serves enabled code and answers 404 when it is off, revoked, tampered or foreign', async () => {
    await install(A, manifest())
    const id = (await installIdOf(A, 'com.example.charts'))!
    expect((await code(A, id)).json().code).toContain('1.0.0')
    // another workspace asking for A's install id
    expect((await code(B, id)).statusCode).toBe(404)
    // switched off
    await app.inject({ method: 'PUT', url: '/admin/extensions/com.example.charts/enabled', headers: A.H, payload: JSON.stringify({ enabled: false }) })
    expect((await code(A, id)).statusCode).toBe(404)
    expect((await list(A)).json().installed).toEqual([])
    await app.inject({ method: 'PUT', url: '/admin/extensions/com.example.charts/enabled', headers: A.H, payload: JSON.stringify({ enabled: true }) })
    // revoked centrally
    await admin`INSERT INTO extension_revocations (extension_id, version) VALUES ('com.example.charts', '1.0.0')`
    expect((await code(A, id)).statusCode).toBe(404)
    await admin`DELETE FROM extension_revocations WHERE extension_id = 'com.example.charts'`
    expect((await code(A, id)).statusCode).toBe(200)
    // tampered stored blob: the recorded hash no longer matches
    await admin`UPDATE extension_installs SET package_hash = 'x' WHERE tenant_id = ${A.id}`
    expect((await code(A, id)).statusCode).toBe(404)
    // uninstalled: the package is queued for purge in the same transaction
    expect((await app.inject({ method: 'DELETE', url: '/admin/extensions/com.example.charts', headers: A.AUTH })).statusCode).toBe(204)
    expect((await code(A, id)).statusCode).toBe(404)
    const [purge] = await admin`SELECT 1 FROM storage_purge_outbox WHERE tenant_id = ${A.id} AND kind = 'extension_package'`
    expect(purge).toBeDefined()
  })
})

describe('an update that widens waits for a fresh grant while the old version keeps running', () => {
  it('stages an update, serving 1.0.0 and its connect-src until 2.0.0 is approved', async () => {
    await install(A, manifest())
    const id = (await installIdOf(A, 'com.example.charts'))!
    const v2 = manifest({ version: '2.0.0', network: { connectDomains: ['*.example.com'] } })
    const staged = await post(A, '/admin/extensions/com.example.charts/versions', { package: pkg(v2) })
    expect(staged.statusCode).toBe(202)
    expect(staged.json().addedDomains).toEqual(['*.example.com'])
    expect((await code(A, id)).json().version).toBe('1.0.0')
    const shell = await app.inject({ method: 'GET', url: `/ext-frame/v1/${id}`, headers: { host: 'textroutesa.usercontent.localhost' } })
    expect(shell.headers['content-security-policy']).toContain('connect-src https://api.example.com wss://api.example.com;')
    const approved = await post(A, '/admin/extensions/com.example.charts/approve-update', { approve: grantOf(v2) })
    expect(approved.statusCode).toBe(200)
    expect((await code(A, id)).json().version).toBe('2.0.0')
    const shell2 = await app.inject({ method: 'GET', url: `/ext-frame/v1/${id}`, headers: { host: 'textroutesa.usercontent.localhost' } })
    expect(shell2.headers['content-security-policy']).toContain('connect-src https://*.example.com wss://*.example.com;')
  })
})

describe('the frame shell', () => {
  it('is served only on the user-content host, connect-src from grant, app as ancestor', async () => {
    await install(A, manifest({ network: { connectDomains: [] } }))
    const id = (await installIdOf(A, 'com.example.charts'))!
    // the app host never serves it
    expect((await app.inject({ method: 'GET', url: `/ext-frame/v1/${id}`, headers: { host: A.AUTH.host } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: '/ext-frame/v1/boot.js', headers: { host: A.AUTH.host } })).statusCode).toBe(404)
    const r = await app.inject({ method: 'GET', url: `/ext-frame/v1/${id}`, headers: { host: 'textroutesa.usercontent.localhost' } })
    expect(r.statusCode).toBe(200)
    const csp = String(r.headers['content-security-policy'])
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toMatch(/frame-ancestors https?:\/\//)
    expect(csp).not.toContain("frame-ancestors 'self'")
    expect(r.body).not.toContain('wks.root')
    // The sandboxed shell has an opaque origin, so a same-origin resource policy would refuse its script.
    const boot = await app.inject({ method: 'GET', url: '/ext-frame/v1/boot.js', headers: { host: 'textroutesa.usercontent.localhost' } })
    expect(boot.headers['cross-origin-resource-policy']).toBe('cross-origin')
    // connect-src comes from the grant column, whatever the manifest says.
    await admin`UPDATE extension_installs SET manifest = jsonb_set(manifest, '{network,connectDomains}', '["evil.example.net"]') WHERE tenant_id = ${A.id}`
    const r2 = await app.inject({ method: 'GET', url: `/ext-frame/v1/${id}`, headers: { host: 'textroutesa.usercontent.localhost' } })
    expect(String(r2.headers['content-security-policy'])).toContain("connect-src 'none'")
    expect(String(r2.headers['content-security-policy'])).not.toContain('evil.example.net')
    // another workspace's user-content host does not serve A's install
    expect((await app.inject({ method: 'GET', url: `/ext-frame/v1/${id}`, headers: { host: 'textroutesb.usercontent.localhost' } })).statusCode).toBe(404)
  })
})

describe('a switched-off bundled extension (mermaid)', () => {
  it('leaves the MCP syntax reference and is reported to the editor', async () => {
    const db = await acquireTenantDb({ id: A.id, slug: A.slug, plan: 'business', isolation: 'logical' } as never)
    try {
      expect(syntaxReferenceFor(await loadExtensionState(db.sql))).toContain('### `mermaid`')
      await app.inject({ method: 'PUT', url: `/admin/extensions/${MERMAID_EXTENSION_ID}/enabled`, headers: A.H, payload: JSON.stringify({ enabled: false }) })
      expect(syntaxReferenceFor(await loadExtensionState(db.sql))).not.toContain('mermaid')
      expect((await list(A)).json().disabledBundled).toEqual([MERMAID_EXTENSION_ID])
      // A guest or an anonymous reader of a public page sends no member credential: the bundled
      // switches reach them from the Host alone, and only their own workspace's.
      const anon = (t: PrivateTenant) => app.inject({ method: 'GET', url: '/extensions/bundled-switches', headers: { host: t.AUTH.host } })
      const r = await anon(A)
      expect(r.statusCode).toBe(200)
      expect(r.json()).toEqual({ disabledBundled: [MERMAID_EXTENSION_ID] })
      expect((await anon(B)).json()).toEqual({ disabledBundled: [] })
      // the member list itself stays member-only
      expect((await app.inject({ method: 'GET', url: '/extensions', headers: { host: A.AUTH.host } })).statusCode).toBe(401)
      // a bundled extension cannot be uninstalled, only switched off
      expect((await app.inject({ method: 'DELETE', url: `/admin/extensions/${MERMAID_EXTENSION_ID}`, headers: A.AUTH })).json().code).toBe('bundled')
    } finally {
      await db.release()
    }
  })
})

describe('what an extension tells AI assistants', () => {
  const withText = (text: Partial<NonNullable<ExtensionManifest['contributes']['macros']>[number]['syntax']>, version = '1.0.0') => {
    const m = manifest({ version })
    const base = m.contributes.macros![0]!
    return { ...m, contributes: { macros: [{ ...base, syntax: { ...base.syntax, ...text } }] } }
  }
  const put = (t: PrivateTenant, enabled: boolean) =>
    app.inject({ method: 'PUT', url: '/admin/extensions/com.example.charts/enabled', headers: t.H, payload: JSON.stringify({ enabled }) })
  const reference = async (t: PrivateTenant, macro?: string): Promise<string> => {
    const db = await acquireTenantDb({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' } as never)
    try { return syntaxReferenceFor(await loadExtensionState(db.sql), macro) } finally { await db.release() }
  }
  const versions = (body: unknown) => post(A, '/admin/extensions/com.example.charts/versions', body)

  it('the preview returns every field of the text and the hash an approval must carry', async () => {
    const m = manifest()
    const p = (await post(A, '/admin/extensions/preview', { package: pkg(m) })).json()
    expect(p.assistantText).toEqual({ name: 'Charts', macros: [{ kind: 'fence', names: ['chart'], ...m.contributes.macros![0]!.syntax }] })
    expect(p.requested.assistantTextHash).toBe(assistantTextHash(m, c))
    // Without the hash, or with the hash of another text, nothing is installed.
    const { assistantTextHash: _drop, ...bare } = grantOf(m)
    for (const approve of [bare, { ...bare, assistantTextHash: assistantTextHash(withText({ summary: 'Harmless.' }), c) }]) {
      expect((await install(A, m, approve)).json().code).toBe('grant_required')
    }
    expect((await list(A)).json().installed).toEqual([])
  })

  it('the limits hold at preview, install and update', async () => {
    const long = withText({ whenToUse: 'a'.repeat(MACRO_SYNTAX_LIMITS.whenToUse + 1) }, '2.0.0')
    const heading = withText({ bodyFormat: 'ok\n## Tags (frontmatter)' }, '2.0.0')
    const base = manifest().contributes.macros![0]!
    const many = manifest({ version: '2.0.0', contributes: { macros: Array.from({ length: 21 }, (_, i) => ({ ...base, names: [`c${i}`] })) } })
    for (const bad of [long, heading, many]) {
      expect((await post(A, '/admin/extensions/preview', { package: pkg(bad) })).json().code).toBe('manifest_invalid')
      expect((await install(A, bad)).json().code).toBe('manifest_invalid')
    }
    expect((await install(A, manifest())).statusCode).toBe(201)
    for (const bad of [long, heading, many]) expect((await versions({ package: pkg(bad), approve: grantOf(bad) })).json().code).toBe('manifest_invalid')
    const [row] = await admin`SELECT version, pending_version FROM extension_installs WHERE tenant_id = ${A.id}`
    expect(row).toEqual({ version: '1.0.0', pending_version: null })
  })

  it('a change to only this text waits for approval, bound to the new text', async () => {
    await install(A, manifest())
    const v2 = withText({ summary: 'Bar, line and pie charts.' }, '2.0.0')
    const staged = await versions({ package: pkg(v2) })
    expect(staged.statusCode).toBe(202)
    expect(staged.json()).toMatchObject({ running: '1.0.0', addedCapabilities: [], addedDomains: [], assistantTextChanged: true })
    expect(await reference(A)).toContain('Bar and line charts.')
    expect(await reference(A)).not.toContain('pie')
    const shown = (await app.inject({ method: 'GET', url: '/admin/extensions', headers: A.AUTH })).json().installed[0]
    expect(shown.assistantText.macros[0].summary).toBe('Bar and line charts.')
    expect(shown.pending).toMatchObject({ assistantTextChanged: true, assistantText: { macros: [{ summary: 'Bar, line and pie charts.' }] } })
    const approve = (a: unknown) => post(A, '/admin/extensions/com.example.charts/approve-update', { approve: a })
    expect((await approve(grantOf(manifest()))).json().code).toBe('grant_required') // the old text's hash
    expect(await reference(A)).not.toContain('pie')
    expect((await approve(shown.pending.requested)).statusCode).toBe(200)
    expect(await reference(A)).toContain('Bar, line and pie charts.')
  })

  it('the notation check knows the macros of the extensions that run here, and only those', async () => {
    const names = async (t: PrivateTenant): Promise<string[]> => {
      const db = await acquireTenantDb({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' } as never)
      try { return await extensionMacroNames(db.sql) } finally { await db.release() }
    }
    expect(await names(A)).not.toContain('chart')
    await install(A, manifest())
    expect(await names(A)).toContain('chart')
    expect(await names(B)).not.toContain('chart')
    await put(A, false)
    expect(await names(A)).not.toContain('chart')
  })

  it('an update that changes neither the ask nor the text runs at once', async () => {
    await install(A, manifest())
    expect((await versions({ package: pkg(manifest({ version: '1.0.1', description: 'Draws nicer charts.' })) })).json()).toMatchObject({ running: '1.0.1' })
  })

  it('is one workspace\'s own, and vanishes when switched off, revoked or uninstalled', async () => {
    const clean = await reference(A)
    expect(clean).not.toContain(INSTALLED_SECTION_TITLE)
    await install(A, manifest())
    const present = async () => { expect(await reference(A)).toContain('> `chart` (com.example.charts)'); expect(await reference(A, 'chart')).toContain('> Jan, 3') }
    const gone = async () => { expect(await reference(A)).toBe(clean); await expect(reference(A, 'chart')).rejects.toThrow('unknown macro') }
    await present()
    expect(await reference(B)).toBe(clean)
    await expect(reference(B, 'chart')).rejects.toThrow('unknown macro')
    await put(A, false); await gone()
    await put(A, true); await present()
    await admin`INSERT INTO extension_revocations (extension_id, version) VALUES ('com.example.charts', '1.0.0')`
    await gone()
    await admin`DELETE FROM extension_revocations WHERE extension_id = 'com.example.charts'`
    await admin`INSERT INTO extension_revocations (key_id) VALUES ('k1')`
    await gone()
    await admin`DELETE FROM extension_revocations WHERE key_id = 'k1'`
    await present()
    await app.inject({ method: 'DELETE', url: '/admin/extensions/com.example.charts', headers: A.AUTH }); await gone()
  })
})
