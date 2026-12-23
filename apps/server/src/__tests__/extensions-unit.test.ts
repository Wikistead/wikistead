import { describe, expect, it } from 'vitest'
import { generateKeyPairSync, sign } from 'node:crypto'
import { packageDigest, type ExtensionManifest } from '@wikistead/extensions'
import { UNLIMITED } from '@wikistead/entitlements'
import { approvalAsk, approvalMatches, checkPackage, nameClash, overInstallLimit, type PackageContext } from '../extensions/install.js'
import { nodePackageCrypto } from '../extensions/crypto.js'
import { extensionFrameOrigin, trustedExtensionKeys } from '../extensions/config.js'
import { ownsFrameAncestors } from '../security-headers.js'
import { FRAME_BOOT_JS, FRAME_SHELL_HTML } from '../extensions/frame-shell.js'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const keys = new Map([['k1', publicKey]])
const crypto = nodePackageCrypto(keys)

function manifest(over: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    id: 'com.example.charts', version: '1.0.0', name: 'Charts', description: 'Draws charts.', author: 'Example', license: 'MIT',
    apiVersion: 1, capabilities: ['theme'], network: { connectDomains: ['api.example.com'] },
    contributes: { macros: [{ kind: 'fence', names: ['chart'], exportFidelity: 'degrade', syntax: { summary: 'Bar and line charts.', whenToUse: 'For numbers people compare.', bodyFormat: 'One label, value pair per line.', example: 'Jan, 3' }, html: { none: true }, liveRender: 'frame' }] },
    ...over,
  }
}
const signed = (m: ExtensionManifest, code = 'wks.root.textContent = "hi"') => ({
  format: 'wikistead-extension/1', manifest: m, code, signatureKeyId: 'k1',
  signature: sign(null, Buffer.from(packageDigest(m, crypto.sha256Hex(code), crypto)), privateKey).toString('base64'),
})
const ctx = (over: Partial<PackageContext> = {}): PackageContext => ({
  reservedHosts: ['acme.wikistead.example', 'acme.usercontent.example'],
  maxPackageBytes: 5_000_000, importMaxBytes: 50_000_000,
  trust: { trustedKeys: new Set(['k1']), revokedKeys: new Set(), revokedVersions: new Set() },
  crypto, ...over,
})

describe('checkPackage', () => {
  it('accepts a signed, valid package', () => {
    const r = checkPackage(signed(manifest()), ctx())
    expect(r.ok).toBe(true)
  })
  it('refuses a package whose domain list was widened after signing (the manifest is signed too)', () => {
    const pkg = signed(manifest())
    const r = checkPackage({ ...pkg, manifest: { ...pkg.manifest, network: { connectDomains: ['api.example.com', 'evil.example.net'] } } }, ctx())
    expect(r).toMatchObject({ ok: false, code: 'package_bad_signature' })
  })
  it('refuses an unknown signer, a revoked key or version, and an unsigned package', () => {
    expect(checkPackage({ ...signed(manifest()), signatureKeyId: 'k2' }, ctx())).toMatchObject({ ok: false, code: 'package_untrusted_key' })
    expect(checkPackage(signed(manifest()), ctx({ trust: { trustedKeys: new Set(['k1']), revokedKeys: new Set(['k1']), revokedVersions: new Set() } }))).toMatchObject({ ok: false, code: 'package_revoked' })
    expect(checkPackage(signed(manifest()), ctx({ trust: { trustedKeys: new Set(['k1']), revokedKeys: new Set(), revokedVersions: new Set(['com.example.charts@1.0.0']) } }))).toMatchObject({ ok: false, code: 'package_revoked' })
    expect(checkPackage({ ...signed(manifest()), signature: '' }, ctx())).toMatchObject({ ok: false, code: 'package_unsigned' })
  })
  it('refuses a package over the size cap before verifying anything', () => {
    expect(checkPackage(signed(manifest(), 'x'.repeat(101)), ctx({ maxPackageBytes: 100 }))).toMatchObject({ ok: false, status: 413, code: 'package_too_large' })
  })
  it('refuses a manifest asking for the workspace\'s own hosts, an IP, or in-process code', () => {
    for (const bad of [
      manifest({ network: { connectDomains: ['acme.wikistead.example'] } }),
      manifest({ network: { connectDomains: ['10.0.0.1'] } }),
      manifest({ contributes: { macros: [{ ...manifest().contributes.macros![0]!, liveRender: 'in-process' }] } }),
    ]) expect(checkPackage(signed(bad), ctx())).toMatchObject({ ok: false, code: 'manifest_invalid' })
  })
})

describe('workspace rules', () => {
  it('a macro name owned by the platform (mermaid) or another install cannot be claimed', () => {
    const squat = manifest({ contributes: { macros: [{ ...manifest().contributes.macros![0]!, names: ['mermaid', 'note', 'chart'] }] } })
    expect(nameClash(squat, [])).toEqual(['mermaid', 'note'])
    expect(nameClash(manifest(), [manifest({ id: 'com.other.charts' })])).toEqual(['chart'])
  })

  it('installs over the plan limit are refused and a downgrade keeps existing ones', () => {
    // Self-host is unlimited. Plan limits come from a registered resolver.
    expect(UNLIMITED.maxInstalledExtensions).toBe(Infinity)
    expect(overInstallLimit(4, 5)).toBe(false)
    expect(overInstallLimit(5, 5)).toBe(true)
    // A downgrade keeps the existing installs and refuses only new ones.
    expect(overInstallLimit(25, 5)).toBe(true)
    expect(overInstallLimit(1_000, Infinity)).toBe(false)
  })

  it('approval must match the request exactly, with no partial grants', () => {
    const m = manifest({ capabilities: ['theme', 'kb.content'] })
    const text = { assistantTextHash: approvalAsk(m, crypto).assistantTextHash }
    expect(approvalMatches(m, { ...text, capabilities: ['kb.content', 'theme'], domains: ['API.example.com'] }, crypto)).toBe(true)
    expect(approvalMatches(m, { ...text, capabilities: ['theme'], domains: ['api.example.com'] }, crypto)).toBe(false)
    expect(approvalMatches(m, { ...text, capabilities: ['theme', 'kb.content'], domains: [] }, crypto)).toBe(false)
    expect(approvalMatches(m, { ...text, capabilities: ['theme', 'kb.content'], domains: ['api.example.com', 'evil.example.net'] }, crypto)).toBe(false)
    expect(approvalMatches(m, undefined, crypto)).toBe(false)
    // The hash of the text shown to the admin is part of the request.
    const grant = { capabilities: ['theme', 'kb.content'], domains: ['api.example.com'] }
    expect(approvalMatches(m, grant, crypto)).toBe(false)
    expect(approvalMatches(m, { ...grant, assistantTextHash: 'x' }, crypto)).toBe(false)
  })
})

describe('operator config', () => {
  it('EXTENSION_FRAME_ORIGIN yields a per-workspace origin or null', () => {
    expect(extensionFrameOrigin('acme', 'https://{tenant}.usercontent.example')).toBe('https://acme.usercontent.example')
    expect(extensionFrameOrigin('acme', undefined)).toBeNull()
    expect(extensionFrameOrigin('acme', 'https://{tenant}.usercontent.example/path')).toBeNull()
    expect(extensionFrameOrigin('acme', 'javascript:alert(1)')).toBeNull()
    expect(extensionFrameOrigin('ac.me', 'https://{tenant}.usercontent.example')).toBeNull()
  })
  it('EXTENSION_TRUSTED_KEYS accepts only ed25519 and one bad entry trusts none', () => {
    const der = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    expect([...trustedExtensionKeys(JSON.stringify({ k1: der })).keys()]).toEqual(['k1'])
    expect(trustedExtensionKeys(JSON.stringify({ k1: der, k2: 'not-a-key' })).size).toBe(0)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    expect(trustedExtensionKeys(JSON.stringify({ k1: rsa })).size).toBe(0)
    expect(trustedExtensionKeys('[]').size).toBe(0)
  })
})

describe('the frame shell', () => {
  it('only an opted-in route with explicit frame-ancestors drops \'self\'', () => {
    const csp = "default-src 'none'; frame-ancestors https://acme.wikistead.example"
    expect(ownsFrameAncestors(true, csp)).toBe(true)
    expect(ownsFrameAncestors(false, csp)).toBe(false)
    expect(ownsFrameAncestors(true, "default-src 'none'")).toBe(false)
    expect(ownsFrameAncestors(true, "frame-ancestors *")).toBe(false)
    expect(ownsFrameAncestors(true, "frame-ancestors https:")).toBe(false)
    expect(ownsFrameAncestors(true, "frame-ancestors https://*.example")).toBe(false)
    expect(ownsFrameAncestors(true, undefined)).toBe(false)
  })
  it('the shell carries no extension code and loads only its own boot script', () => {
    expect(FRAME_SHELL_HTML).toContain('<script src="boot.js"></script>')
    expect(FRAME_SHELL_HTML).not.toMatch(/<script>(?!<\/script>)/)
    // The boot script accepts one port and nothing after it.
    expect(FRAME_BOOT_JS).toContain('if (port || !ev.data || ev.data.type !== "wks-port"')
  })
})
