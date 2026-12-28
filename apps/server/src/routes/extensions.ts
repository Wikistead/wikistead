// A workspace's extensions.
//
//   GET    /extensions                            member   the manifest set the editor needs
//   GET    /extensions/bundled-switches           public   switched-off bundled ones (guests, public readers)
//   GET    /extensions/:installId/code            member   installed code, for the host to pass to its frame
//   GET    /admin/extensions                      admin    bundled and installed, grants, updates, limits
//   POST   /admin/extensions/preview              admin    check a package and show its asks, storing nothing
//   POST   /admin/extensions                      admin    install, approving everything it asks for
//   POST   /admin/extensions/:id/versions         admin    upload an update (wider asks or new AI text wait)
//   POST   /admin/extensions/:id/approve-update   admin    grant a waiting update
//   PUT    /admin/extensions/:id/enabled          admin    switch on or off
//   DELETE /admin/extensions/:id                  admin    uninstall (the source stays in the page)
//   GET    /ext-frame/v1 (boot and /:installId)   public   user-content host only
//
// Member-facing reads return the same 404 for not installed, switched off, revoked and other workspace.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Sql } from 'postgres'
import { requireTenantAdmin } from '@wikistead/authz'
import { emit } from '@wikistead/events'
import { resolveEntitlements } from '@wikistead/entitlements'
import {
  assistantText,
  assistantTextChanged,
  BUNDLED_EXTENSIONS,
  canRunExtension,
  extensionFrameCsp,
  findBundledExtension,
  needsRegrant,
  packageDigest,
  regrantNeeded,
  requestedGrant,
  type ExtensionManifest,
} from '@wikistead/extensions'
import { problem } from '../problem.js'
import { IMPORT_MAX_ENTRY_BYTES } from '../import/index.js'
import { tenantAppOrigins } from '../email/base-url.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { extensionFrameOrigin, operatorMaxPackageBytes, trustedExtensionKeys } from '../extensions/config.js'
import { nodePackageCrypto } from '../extensions/crypto.js'
import { isRevoked, loadExtensionState, loadInstallRows, loadRevocations, type InstallRow } from '../extensions/state.js'
import { approvalAsk, approvalMatches, checkPackage, nameClash, overInstallLimit, type PackageContext } from '../extensions/install.js'
import { FRAME_BOOT_JS, FRAME_SHELL_HTML } from '../extensions/frame-shell.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const EXT_ID_RE = /^[a-z][a-z0-9.-]{2,127}$/

function hostOf(origin: string | null): string | null {
  if (!origin) return null
  try { return new URL(origin).hostname.toLowerCase() } catch { return null }
}

const requestHostname = (req: FastifyRequest) => (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '')

async function adminOr403(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  try {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return true
  } catch {
    await problem(reply, 403, 'admin_required', 'admin only')
    return false
  }
}

// The text hash an approval binds to needs sha-256 only, so no signing keys are loaded for it.
const hashCrypto = nodePackageCrypto(new Map())

const packageKey = (tenantId: string, extensionId: string, version: string, hash: string) =>
  `${tenantId}/extensions/${extensionId}/${version}-${hash.slice(0, 16)}.js`

/** What a member's editor needs to know about one installed extension (no code, no grant details). */
function memberView(row: InstallRow) {
  const m = row.manifest
  return {
    installId: row.install_id,
    id: m.id,
    version: m.version,
    name: m.name,
    macros: (m.contributes.macros ?? []).map((c) => ({ kind: c.kind, names: c.names, exportFidelity: c.exportFidelity, richEdit: c.richEdit === 'frame' })),
    importers: (m.contributes.importers ?? []).map((i) => ({ id: i.id, label: i.label, accepts: i.accepts, maxBytes: i.maxBytes })),
  }
}

export async function extensionsPlugin(app: FastifyInstance) {
  const bodyLimit = operatorMaxPackageBytes() * 2 + 1_000_000 // JSON-escaped code plus the manifest

  async function packageContext(req: FastifyRequest, sql: Sql): Promise<PackageContext> {
    const keys = trustedExtensionKeys()
    const revoked = await loadRevocations(sql)
    const ent = resolveEntitlements(req.tenant.plan)
    const frameHost = hostOf(extensionFrameOrigin(req.tenant.slug))
    const appHosts = (await tenantAppOrigins(sql, req.tenant)).map(hostOf).filter((h): h is string => !!h)
    return {
      reservedHosts: [...appHosts, ...(frameHost ? [frameHost] : []), requestHostname(req)].filter(Boolean),
      maxPackageBytes: Math.min(ent.maxExtensionPackageBytes, operatorMaxPackageBytes()),
      importMaxBytes: IMPORT_MAX_ENTRY_BYTES,
      trust: { trustedKeys: new Set(keys.keys()), revokedKeys: revoked.keys, revokedVersions: revoked.versions },
      crypto: nodePackageCrypto(keys),
    }
  }

  // ── member reads ─────────────────────────────────────────────────────────────────────────────────
  app.get('/extensions', async (req) => {
    const state = await loadExtensionState(req.db.sql)
    const rows = await loadInstallRows(req.db.sql)
    const running = rows.filter((r) => canRunExtension(state, r.extension_id))
    return {
      disabledBundled: [...state.disabledBundled].filter((id) => !!findBundledExtension(id)),
      frameOrigin: extensionFrameOrigin(req.tenant.slug),
      installed: running.map(memberView),
    }
  })

  // Guests and anonymous readers render the same macros, so they need the same switches. Public, since
  // which bundled extensions are off is not secret and nothing about installed ones is included.
  app.get('/extensions/bundled-switches', { config: { public: true } }, async (req) => {
    const rows = await req.db.sql<{ extension_id: string }[]>`SELECT extension_id FROM extension_settings WHERE enabled = false`
    return { disabledBundled: rows.map((r) => r.extension_id).filter((id) => !!findBundledExtension(id)) }
  })

  app.get<{ Params: { installId: string } }>('/extensions/:installId/code', async (req, reply) => {
    const id = req.params.installId
    if (!UUID_RE.test(id)) return problem(reply, 404, 'not_found', 'not found')
    const [row] = await req.db.sql<InstallRow[]>`SELECT * FROM extension_installs WHERE install_id = ${id}`
    const state = row ? await loadExtensionState(req.db.sql) : null
    if (!row || !state || !canRunExtension(state, row.extension_id)) return problem(reply, 404, 'not_found', 'not found')
    let code: string
    try {
      code = Buffer.from(await app.storageDriver.getObject(row.package_key)).toString('utf8')
    } catch {
      return problem(reply, 404, 'not_found', 'not found')
    }
    // The stored bytes must still be the signed version: recompute the package digest from the
    // recorded manifest and the code we are about to hand out.
    const c = nodePackageCrypto(new Map())
    if (c.sha256Hex(packageDigest(row.manifest, c.sha256Hex(code), c)) !== row.package_hash) {
      req.log.error({ extensionId: row.extension_id }, 'extension package does not match its recorded hash')
      return problem(reply, 404, 'not_found', 'not found')
    }
    reply.header('Cache-Control', 'no-store')
    return { installId: row.install_id, version: row.version, code }
  })

  // ── admin ────────────────────────────────────────────────────────────────────────────────────────
  app.get('/admin/extensions', async (req, reply) => {
    if (!(await adminOr403(app, req, reply))) return
    const sql = req.db.sql
    const state = await loadExtensionState(sql)
    const rows = await loadInstallRows(sql)
    const revoked = await loadRevocations(sql)
    const ent = resolveEntitlements(req.tenant.plan)
    return {
      bundled: BUNDLED_EXTENSIONS.map((b) => ({
        id: b.manifest.id, name: b.manifest.name, description: b.manifest.description, version: b.manifest.version,
        enabled: !state.disabledBundled.has(b.manifest.id),
      })),
      installed: rows.map((r) => {
        const pending = r.pending_manifest
          ? {
              version: r.pending_version,
              ...regrantNeeded({ capabilities: r.granted_capabilities, domains: r.granted_domains }, r.manifest, r.pending_manifest),
              assistantText: assistantText(r.pending_manifest),
              requested: approvalAsk(r.pending_manifest, hashCrypto),
            }
          : null
        return {
          id: r.extension_id, installId: r.install_id, name: r.manifest.name, description: r.manifest.description, author: r.manifest.author,
          license: r.manifest.license, version: r.version, enabled: r.enabled, revoked: isRevoked(revoked, r),
          grantedCapabilities: r.granted_capabilities, grantedDomains: r.granted_domains,
          macros: (r.manifest.contributes.macros ?? []).flatMap((m) => m.names), importers: (r.manifest.contributes.importers ?? []).map((i) => i.label),
          assistantText: assistantText(r.manifest), installedAt: r.installed_at, updatedAt: r.updated_at, pending,
        }
      }),
      limits: {
        installedCount: rows.length,
        maxInstalled: Number.isFinite(ent.maxInstalledExtensions) ? ent.maxInstalledExtensions : null,
        maxPackageBytes: Math.min(ent.maxExtensionPackageBytes, operatorMaxPackageBytes()),
      },
      frameOriginConfigured: extensionFrameOrigin(req.tenant.slug) !== null,
      signersConfigured: trustedExtensionKeys().size > 0,
    }
  })

  app.post<{ Body: { package?: unknown } }>('/admin/extensions/preview', { bodyLimit }, async (req, reply) => {
    if (!(await adminOr403(app, req, reply))) return
    const sql = req.db.sql
    const checked = checkPackage(req.body?.package, await packageContext(req, sql))
    if (!checked.ok) return problem(reply, checked.status, checked.code, checked.message, checked.errors ? { errors: checked.errors } : undefined)
    const rows = await loadInstallRows(sql)
    const current = rows.find((r) => r.extension_id === checked.manifest.id)
    const clash = nameClash(checked.manifest, rows.filter((r) => r.extension_id !== checked.manifest.id).map((r) => r.manifest))
    return {
      manifest: { id: checked.manifest.id, version: checked.manifest.version, name: checked.manifest.name, description: checked.manifest.description, author: checked.manifest.author, license: checked.manifest.license },
      requested: approvalAsk(checked.manifest, hashCrypto),
      // The admin reads what AI assistants will be told before approving it.
      assistantText: assistantText(checked.manifest),
      assistantTextChanged: current ? assistantTextChanged(current.manifest, checked.manifest) : false,
      installedVersion: current?.version ?? null,
      nameClash: clash,
      codeBytes: checked.codeBytes,
    }
  })

  app.post<{ Body: { package?: unknown; approve?: unknown } }>('/admin/extensions', { bodyLimit }, async (req, reply) => {
    if (!(await adminOr403(app, req, reply))) return
    const sql = req.db.sql
    const checked = checkPackage(req.body?.package, await packageContext(req, sql))
    if (!checked.ok) return problem(reply, checked.status, checked.code, checked.message, checked.errors ? { errors: checked.errors } : undefined)
    const m = checked.manifest
    const rows = await loadInstallRows(sql)
    if (rows.some((r) => r.extension_id === m.id)) return problem(reply, 409, 'already_installed', 'this extension is installed; upload the package as an update')
    const clash = nameClash(m, rows.map((r) => r.manifest))
    if (clash.length) return problem(reply, 409, 'macro_name_taken', `these macro names are already in use: ${clash.join(', ')}`)
    const ent = resolveEntitlements(req.tenant.plan)
    if (overInstallLimit(rows.length, ent.maxInstalledExtensions)) {
      return problem(reply, 403, 'extension_limit', `this workspace can have at most ${ent.maxInstalledExtensions} installed extensions`)
    }
    if (!approvalMatches(m, req.body?.approve, hashCrypto)) {
      return problem(reply, 400, 'grant_required', 'approve everything the extension asks for, or do not install it', { requested: approvalAsk(m, hashCrypto), assistantText: assistantText(m) })
    }
    const grant = requestedGrant(m)
    const key = packageKey(req.tenant.id, m.id, m.version, checked.packageHash)
    await app.storageDriver.putObject(key, Buffer.from(checked.code, 'utf8'), 'text/javascript')
    try {
      await sql`
        INSERT INTO extension_installs (tenant_id, extension_id, version, package_hash, package_key, manifest, signature_key_id,
          granted_capabilities, granted_domains, installed_by, updated_by)
        VALUES (${req.tenant.id}, ${m.id}, ${m.version}, ${checked.packageHash}, ${key}, ${sql.json(m as never)}, ${checked.signatureKeyId},
          ${grant.capabilities}, ${grant.domains}, ${req.user.sub}, ${req.user.sub})`
    } catch (err) {
      // The object was stored but the row was not written, so queue it for purge.
      await enqueueStoragePurge(sql, { tenantId: req.tenant.id, kind: 'extension_package', s3Key: key }).catch(() => {})
      if ((err as { code?: string }).code === '23505') return problem(reply, 409, 'already_installed', 'this extension is installed; upload the package as an update')
      throw err
    }
    emit({ type: 'tenant.extension_changed', tenantId: req.tenant.id, actorId: req.user.sub, action: 'installed', extensionId: m.id, version: m.version, grantedCapabilities: grant.capabilities, grantedDomains: grant.domains })
    return reply.code(201).send({ id: m.id, version: m.version, granted: grant })
  })

  app.post<{ Params: { id: string }; Body: { package?: unknown; approve?: unknown } }>('/admin/extensions/:id/versions', { bodyLimit }, async (req, reply) => {
    if (!(await adminOr403(app, req, reply))) return
    const sql = req.db.sql
    const checked = checkPackage(req.body?.package, await packageContext(req, sql))
    if (!checked.ok) return problem(reply, checked.status, checked.code, checked.message, checked.errors ? { errors: checked.errors } : undefined)
    const m = checked.manifest
    if (m.id !== req.params.id) return problem(reply, 400, 'extension_mismatch', 'the package is a different extension')
    const rows = await loadInstallRows(sql)
    const row = rows.find((r) => r.extension_id === m.id)
    if (!row) return problem(reply, 404, 'not_found', 'not found')
    if (m.version === row.version || m.version === row.pending_version) return problem(reply, 409, 'same_version', 'this version is already uploaded; a version is immutable')
    const clash = nameClash(m, rows.filter((r) => r.extension_id !== m.id).map((r) => r.manifest))
    if (clash.length) return problem(reply, 409, 'macro_name_taken', `these macro names are already in use: ${clash.join(', ')}`)
    const need = regrantNeeded({ capabilities: row.granted_capabilities, domains: row.granted_domains }, row.manifest, m)
    const key = packageKey(req.tenant.id, m.id, m.version, checked.packageHash)
    await app.storageDriver.putObject(key, Buffer.from(checked.code, 'utf8'), 'text/javascript')
    // A narrowing update (or a widening approved in this request) takes effect now with exactly what it asks for.
    if (!needsRegrant(need) || approvalMatches(m, req.body?.approve, hashCrypto)) {
      const grant = requestedGrant(m)
      await req.db.tx(async (tx) => {
        await tx`
          UPDATE extension_installs SET version = ${m.version}, package_hash = ${checked.packageHash}, package_key = ${key},
            manifest = ${tx.json(m as never)}, signature_key_id = ${checked.signatureKeyId},
            granted_capabilities = ${grant.capabilities}, granted_domains = ${grant.domains},
            pending_version = NULL, pending_package_hash = NULL, pending_package_key = NULL, pending_manifest = NULL, pending_signature_key_id = NULL,
            updated_by = ${req.user.sub}, updated_at = now()
          WHERE extension_id = ${m.id}`
        await enqueueStoragePurge(tx, { tenantId: req.tenant.id, kind: 'extension_package', s3Key: row.package_key })
        if (row.pending_package_key) await enqueueStoragePurge(tx, { tenantId: req.tenant.id, kind: 'extension_package', s3Key: row.pending_package_key })
      })
      emit({ type: 'tenant.extension_changed', tenantId: req.tenant.id, actorId: req.user.sub, action: 'update_approved', extensionId: m.id, version: m.version, grantedCapabilities: grant.capabilities, grantedDomains: grant.domains })
      return { id: m.id, version: m.version, running: m.version }
    }
    // Otherwise stage it, and the old version keeps running with its old grant.
    await req.db.tx(async (tx) => {
      await tx`
        UPDATE extension_installs SET pending_version = ${m.version}, pending_package_hash = ${checked.packageHash}, pending_package_key = ${key},
          pending_manifest = ${tx.json(m as never)}, pending_signature_key_id = ${checked.signatureKeyId}, updated_by = ${req.user.sub}, updated_at = now()
        WHERE extension_id = ${m.id}`
      if (row.pending_package_key) await enqueueStoragePurge(tx, { tenantId: req.tenant.id, kind: 'extension_package', s3Key: row.pending_package_key })
    })
    emit({ type: 'tenant.extension_changed', tenantId: req.tenant.id, actorId: req.user.sub, action: 'update_staged', extensionId: m.id, version: m.version })
    return reply.code(202).send({ id: m.id, running: row.version, pending: m.version, addedCapabilities: need.addedCapabilities, addedDomains: need.addedDomains, assistantTextChanged: need.assistantTextChanged, assistantText: assistantText(m), requested: approvalAsk(m, hashCrypto) })
  })

  app.post<{ Params: { id: string }; Body: { approve?: unknown } }>('/admin/extensions/:id/approve-update', async (req, reply) => {
    if (!(await adminOr403(app, req, reply))) return
    if (!EXT_ID_RE.test(req.params.id)) return problem(reply, 404, 'not_found', 'not found')
    const [row] = await req.db.sql<InstallRow[]>`SELECT * FROM extension_installs WHERE extension_id = ${req.params.id}`
    if (!row || !row.pending_manifest || !row.pending_version || !row.pending_package_key || !row.pending_package_hash || !row.pending_signature_key_id) {
      return problem(reply, 404, 'not_found', 'no update is waiting')
    }
    const m: ExtensionManifest = row.pending_manifest
    if (!approvalMatches(m, req.body?.approve, hashCrypto)) return problem(reply, 400, 'grant_required', 'approve everything the update asks for', { requested: approvalAsk(m, hashCrypto), assistantText: assistantText(m) })
    const revoked = await loadRevocations(req.db.sql)
    if (isRevoked(revoked, { extension_id: row.extension_id, version: row.pending_version, signature_key_id: row.pending_signature_key_id })) {
      return problem(reply, 422, 'package_revoked', 'this version has been revoked')
    }
    const grant = requestedGrant(m)
    await req.db.tx(async (tx) => {
      await tx`
        UPDATE extension_installs SET version = pending_version, package_hash = pending_package_hash, package_key = pending_package_key,
          manifest = pending_manifest, signature_key_id = pending_signature_key_id,
          granted_capabilities = ${grant.capabilities}, granted_domains = ${grant.domains},
          pending_version = NULL, pending_package_hash = NULL, pending_package_key = NULL, pending_manifest = NULL, pending_signature_key_id = NULL,
          updated_by = ${req.user.sub}, updated_at = now()
        WHERE extension_id = ${row.extension_id} AND pending_version = ${row.pending_version}`
      await enqueueStoragePurge(tx, { tenantId: req.tenant.id, kind: 'extension_package', s3Key: row.package_key })
    })
    emit({ type: 'tenant.extension_changed', tenantId: req.tenant.id, actorId: req.user.sub, action: 'update_approved', extensionId: row.extension_id, version: row.pending_version, grantedCapabilities: grant.capabilities, grantedDomains: grant.domains })
    return { id: row.extension_id, version: row.pending_version, granted: grant }
  })

  app.put<{ Params: { id: string }; Body: { enabled?: unknown } }>('/admin/extensions/:id/enabled', async (req, reply) => {
    if (!(await adminOr403(app, req, reply))) return
    const enabled = req.body?.enabled
    if (typeof enabled !== 'boolean') return problem(reply, 400, 'enabled_required', 'enabled must be true or false')
    const id = req.params.id
    if (findBundledExtension(id)) {
      await req.db.sql`
        INSERT INTO extension_settings (tenant_id, extension_id, enabled, updated_by)
        VALUES (${req.tenant.id}, ${id}, ${enabled}, ${req.user.sub})
        ON CONFLICT (tenant_id, extension_id) DO UPDATE SET enabled = ${enabled}, updated_by = ${req.user.sub}, updated_at = now()`
    } else {
      if (!EXT_ID_RE.test(id)) return problem(reply, 404, 'not_found', 'not found')
      const updated = await req.db.sql`UPDATE extension_installs SET enabled = ${enabled}, updated_by = ${req.user.sub}, updated_at = now() WHERE extension_id = ${id} RETURNING version`
      if (updated.count === 0) return problem(reply, 404, 'not_found', 'not found')
    }
    emit({ type: 'tenant.extension_changed', tenantId: req.tenant.id, actorId: req.user.sub, action: enabled ? 'enabled' : 'disabled', extensionId: id, version: null })
    return { id, enabled }
  })

  app.delete<{ Params: { id: string } }>('/admin/extensions/:id', async (req, reply) => {
    if (!(await adminOr403(app, req, reply))) return
    const id = req.params.id
    if (findBundledExtension(id)) return problem(reply, 409, 'bundled', 'a bundled extension can be switched off, not uninstalled')
    if (!EXT_ID_RE.test(id)) return problem(reply, 404, 'not_found', 'not found')
    const gone = await req.db.tx(async (tx) => {
      const [row] = await tx<{ version: string; package_key: string; pending_package_key: string | null }[]>`
        DELETE FROM extension_installs WHERE extension_id = ${id} RETURNING version, package_key, pending_package_key`
      if (!row) return null
      await enqueueStoragePurge(tx, { tenantId: req.tenant.id, kind: 'extension_package', s3Key: row.package_key })
      if (row.pending_package_key) await enqueueStoragePurge(tx, { tenantId: req.tenant.id, kind: 'extension_package', s3Key: row.pending_package_key })
      return row
    })
    if (!gone) return problem(reply, 404, 'not_found', 'not found')
    emit({ type: 'tenant.extension_changed', tenantId: req.tenant.id, actorId: req.user.sub, action: 'uninstalled', extensionId: id, version: gone.version })
    return reply.code(204).send()
  })

  // ── the frame shell (user-content host only) ────────────────────────────────────────────────────
  // Served only when the request arrived on this workspace's configured user-content host, so the
  // shell (and the extension code it will run) can never share the app's origin. No cookies are read.
  const onFrameHost = (req: FastifyRequest) => {
    const host = hostOf(extensionFrameOrigin(req.tenant.slug))
    return host !== null && host === requestHostname(req)
  }

  app.get('/ext-frame/v1/boot.js', { config: { public: true } }, async (req, reply) => {
    if (!onFrameHost(req)) return problem(reply, 404, 'not_found', 'not found')
    reply.header('Content-Type', 'text/javascript; charset=utf-8')
    reply.header('Cache-Control', 'public, max-age=300')
    // The shell is sandboxed without allow-same-origin, so its own script is a cross-origin load.
    reply.header('Cross-Origin-Resource-Policy', 'cross-origin')
    return reply.send(FRAME_BOOT_JS)
  })

  app.get<{ Params: { installId: string } }>('/ext-frame/v1/:installId', { config: { public: true, ownFrameAncestors: true } }, async (req, reply) => {
    if (!onFrameHost(req) || !UUID_RE.test(req.params.installId)) return problem(reply, 404, 'not_found', 'not found')
    const [row] = await req.db.sql<InstallRow[]>`SELECT * FROM extension_installs WHERE install_id = ${req.params.installId}`
    const state = row ? await loadExtensionState(req.db.sql) : null
    if (!row || !state || !canRunExtension(state, row.extension_id)) return problem(reply, 404, 'not_found', 'not found')
    const ancestors = (await tenantAppOrigins(req.db.sql, req.tenant)).filter((o) => /^https?:\/\/[^\s;,*]+$/.test(o))
    if (ancestors.length === 0) return problem(reply, 404, 'not_found', 'not found')
    // connect-src from the grant, never the manifest.
    reply.header('Content-Security-Policy', `${extensionFrameCsp(row.granted_domains)}; frame-ancestors ${ancestors.join(' ')}`)
    reply.header('Referrer-Policy', 'no-referrer')
    reply.header('Content-Type', 'text/html; charset=utf-8')
    reply.header('Cache-Control', 'no-store')
    return reply.send(FRAME_SHELL_HTML)
  })
}
