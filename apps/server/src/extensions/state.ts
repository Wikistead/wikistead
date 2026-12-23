// A workspace's extension state, read under its RLS-scoped connection. Every
// reader of the manifest set (the HTML export, the MCP syntax reference, the editor's /extensions
// answer, the frame shell and the code route) goes through here, so "switched off", "uninstalled" and
// "revoked" mean the same thing everywhere.
import type { Sql } from 'postgres'
import type { ExtensionManifest, InstalledExtension, WorkspaceExtensionState } from '@wikistead/extensions'

export interface InstallRow {
  extension_id: string
  install_id: string
  version: string
  package_hash: string
  package_key: string
  manifest: ExtensionManifest
  signature_key_id: string
  granted_capabilities: string[]
  granted_scopes: Record<string, unknown>
  granted_domains: string[]
  enabled: boolean
  pending_version: string | null
  pending_package_hash: string | null
  pending_package_key: string | null
  pending_manifest: ExtensionManifest | null
  pending_signature_key_id: string | null
  installed_by: string
  installed_at: Date
  updated_by: string
  updated_at: Date
}

export interface Revocations {
  readonly keys: ReadonlySet<string>
  readonly versions: ReadonlySet<string>
}

export async function loadRevocations(sql: Sql): Promise<Revocations> {
  const rows = await sql<{ key_id: string | null; extension_id: string | null; version: string | null }[]>`
    SELECT key_id, extension_id, version FROM extension_revocations`
  return {
    keys: new Set(rows.filter((r) => r.key_id).map((r) => r.key_id!)),
    versions: new Set(rows.filter((r) => r.extension_id && r.version).map((r) => `${r.extension_id}@${r.version}`)),
  }
}

export const isRevoked = (r: Revocations, row: Pick<InstallRow, 'extension_id' | 'version' | 'signature_key_id'>): boolean =>
  r.keys.has(row.signature_key_id) || r.versions.has(`${row.extension_id}@${row.version}`)

export async function loadInstallRows(sql: Sql): Promise<InstallRow[]> {
  return sql<InstallRow[]>`SELECT * FROM extension_installs ORDER BY installed_at, extension_id`
}

export async function loadExtensionState(sql: Sql): Promise<WorkspaceExtensionState> {
  const [settings, rows, revoked] = await Promise.all([
    sql<{ extension_id: string; enabled: boolean }[]>`SELECT extension_id, enabled FROM extension_settings`,
    loadInstallRows(sql),
    loadRevocations(sql),
  ])
  const installed: InstalledExtension[] = rows.map((r) => ({
    installId: r.install_id,
    manifest: r.manifest,
    enabled: r.enabled,
    revoked: isRevoked(revoked, r),
    grantedCapabilities: r.granted_capabilities,
    grantedDomains: r.granted_domains,
  }))
  return { disabledBundled: new Set(settings.filter((s) => !s.enabled).map((s) => s.extension_id)), installed }
}
