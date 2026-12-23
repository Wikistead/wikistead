// Keeps the hand-written OpenAPI spec (docs/api/openapi.yaml) in sync with the routes: every route
// registered in the source must be documented or listed as excluded below.
import { parse as parseYaml } from 'yaml'
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const routesDir = join(here, '../routes')
const specPath = join(here, '../../../../docs/api/openapi.yaml')

// Route surfaces intentionally out of the REST spec (each has its own contract — see
// docs/api-reference.md "Coverage"). Prefix match.
const EXCLUDED_PREFIXES = [
  '/auth/',                        // browser session flows (cookie BFF)
  '/setup',                        // the one-time first-run setup screen's plumbing (sets a session cookie; not an integration surface)
  '/admin/',                       // admin console API
  '/billing/',                     // billing status for the admin screen
  '/mcp',                          // MCP endpoints (documented via MCP itself)
  '/.well-known/',                 // OAuth metadata for MCP clients
  '/public/',                      // anonymous public reader
  '/pub/',                         // crawler-facing HTML shell (not a JSON API)
  '/robots.txt', '/sitemap.xml',   // crawler surface
  '/healthz', '/readyz',           // infra probes
]
// Individual routes left out of the v1 spec: internal UI plumbing, not a stable integration surface.
const EXCLUDED_PATHS = new Set([
  '/', // root
  '/pages/link-status',            // editor dead-link decoration feed (bulk, UI-shaped)
  '/pages/:pageId/title-dictionary', // editor auto-link dictionary (UI-shaped)
  '/pages/:pageId/embed',          // editor embed resolution (UI-shaped)
  '/pages/:pageId/embed/frameability', // the async per-URL frameability probe beside it (UI-shaped)
  '/pages/:pageId/plantuml/render', // editor diagram proxy
  // The editor's extension plumbing. The list and the code fetch feed the macro
  // registry and the sandbox frame; the frame routes serve HTML and a script on the user-content host.
  // None is a JSON integration surface; installs are managed under /admin/, excluded above.
  '/ext-frame/v1/boot.js', '/ext-frame/v1/:installId',
  '/extensions/bundled-switches', // the bundled switches for guests and public readers (UI plumbing, like /branding)
  '/templates/:id/plantuml/render', // editor diagram proxy (template preview)
  '/pages/:pageId/private', '/pages/:pageId/public', '/pages/:pageId/restrict', '/pages/:pageId/freeze', // permission dialog plumbing (grants API covers integration)
  '/email/unsubscribe', // token-addressed one-click endpoint (unsub+jwt in the mail; not a client API)
  '/spaces/:spaceId/access', '/spaces/:spaceId/public-access', '/spaces/:spaceId/comment-open', // space settings plumbing
  '/spaces/:spaceId/workspace-admins', // the inherited workspace-admin rows beside the roster (space settings plumbing, like /access)
  '/spaces/:spaceId/workspace-access', // the access ladder's workspace-wide rung, beside public-access (space settings plumbing)
  '/spaces/:spaceId/groups', '/spaces/:spaceId/member-candidates', '/spaces/:spaceId/pages-overview', // space settings plumbing
  '/spaces/:spaceId/page-creation-policy', // page-creation-policy knob (space settings plumbing)
  '/spaces/:spaceId/abuse-filter', // per-space moderation policy (space settings plumbing)
  '/spaces/:spaceId/pages/bulk-delete', // Pages-tab bulk delete (space settings plumbing, per-page authz inside)
  '/spaces/:spaceId/pages/bulk-publish', // Pages-tab bulk publish (space settings plumbing, per-page authz inside)
  '/spaces/:spaceId/pages/bulk-visibility', // Pages-tab bulk visibility (space settings plumbing, per-page authz inside)
  '/spaces/:spaceId/pages/bulk-move', // Pages-tab bulk move (both-sides manage inside)
  '/spaces/:spaceId/pages/bulk-export', // Pages-tab selection export (space settings plumbing, per-page view gate inside)
  '/spaces/:spaceId/assignable-roles', // manager-readable role list for the in-space assignment picker (space settings plumbing)
  '/pages/:pageId/assignable-roles', // the same list for the page dialog — a page-only manager cannot reach the space one
  '/admin/roles', '/admin/roles/:roleId', '/admin/roles/tenant-defaults', // custom-role definitions + default presets (admin console plumbing)
  '/admin/roles/assignments', '/admin/roles/:roleId/assignments', '/admin/roles/assignments/:assignmentId', // role assignments (admin console plumbing)
  '/admin/roles/admin-mappings', '/admin/roles/admin-mappings/:mappingId', // IdP group -> tenant admin declarations (admin console plumbing)
  '/spaces/:spaceId/branding', '/spaces/:spaceId/icon-image', '/branding', '/branding/logo', '/tenant/branding', '/tenant/branding/logo', // branding/UI
  // Second-factor enrollment: account-screen plumbing (the secret is shown once to a person).
  '/me/factors', '/me/factors/totp', '/me/factors/:id/confirm', '/me/factors/:id',
  '/me/factors/passkey', '/me/factors/:id/passkey', // the same account-screen plumbing
  '/me/factors/:id/remove-challenge', // the proof a passkey gives before it goes
  '/me/factors/reset', // the opt-in "reset every factor" on the same security tab
  // Recovery codes: shown once to a person, not meant for an integration to store.
  '/me/recovery-codes', '/me/recovery-codes/challenge',
  // Linking and unlinking sign-in methods (the OIDC callback is under /auth/).
  '/me/connections', '/me/connections/:connectionId/link/start', '/me/connections/:connectionId/link',
  // The account screen's session list. Cookie sessions only; bearer callers get 404.
  '/me/sessions', '/me/sessions/:id', '/me/sessions/sign-out-others',
  '/me/connected-apps', '/me/connected-apps/:clientId', // the same screen and the same cookie-only rule
  '/me/capabilities', '/me/avatar', '/members/:sub', '/members/:sub/avatar-image', // account/invite UI plumbing
  '/public-surface', // read-only publish-to-the-web switch for the share dialog (app-shell plumbing)
  '/members/pending-notice', // the pending-invitation banner's poll (app-shell plumbing)
  '/members/group-sources', // whether any group source exists (app-shell plumbing)
  // AI feature routes have their own contract. The undo route is panel-only (`restore_draft` is not in
  // any tool schema).
  '/ai/ask', '/ai/capability', '/ai/assistant/:invocationId/confirm', '/ai/assistant/undo/edit_body', // AI feature surface (own contract)
  // Server-sent event streams have no OpenAPI request/response shape to document.
  '/ai/transform', '/ai/assistant/stream',
  '/pages/:pageId/mentionable',    // comment @-mention candidates (UI-shaped)
  '/pages/:pageId/member-candidates', // permissions-dialog member typeahead (UI-shaped)
  '/pages/:pageId/comment-audience', // permissions-dialog comment override (UI-shaped)
  '/pages/:pageId/tasks/toggle',   // read-surface checkbox flip (UI plumbing; publish covers integration)
  '/pages/:pageId/revisions/revert-actor', // moderation one-click revert (moderation UI surface)
  '/me/activity',                  // personal contribution-heatmap feed (account UI-shaped)
  '/pages/:pageId/view',           // page-view beacon (analytics UI plumbing)
  '/tenant/abuse-filter',          // tenant-admin abuse-filter config (admin surface like /tenant/branding)
  '/tenant/guest-limits',          // tenant-admin guest rate caps (the same admin surface)
])

function extractRoutes(): string[] {
  const files = readdirSync(routesDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  const out = new Set<string>()
  for (const f of files) {
    const src = readFileSync(join(routesDir, f), 'utf8')
    // Multiline-tolerant: app.<method><generics?>( ... '<path>' — the path may sit on the next line.
    const re = /app\.(get|post|put|patch|delete)\s*(?:<[^>]*(?:>[^(<]*)*?>)?\s*\(\s*\n?\s*'([^']+)'/g
    for (const m of src.matchAll(re)) out.add(m[2]!)
  }
  return [...out].sort()
}

describe('API inventory and OpenAPI spec', () => {
  it('every route is documented in openapi.yaml or explicitly excluded', () => {
    const spec = readFileSync(specPath, 'utf8')
    // spec paths use {param}; source uses :param — normalize source → spec form
    const toSpecPath = (p: string) => p.replace(/:([A-Za-z]+)/g, '{$1}')
    const undocumented: string[] = []
    for (const route of extractRoutes()) {
      if (EXCLUDED_PREFIXES.some((pre) => route === pre || route.startsWith(pre))) continue
      if (EXCLUDED_PATHS.has(route)) continue
      const specForm = `  ${toSpecPath(route)}:`
      if (!spec.includes(specForm)) undocumented.push(route)
    }
    expect(undocumented, `routes missing from docs/api/openapi.yaml (document them or add a deliberate exclusion): ${undocumented.join(', ')}`).toEqual([])
  })

  // The coverage check above does not parse the YAML, so a broken spec would pass it.
  it('the spec parses as YAML and is minimally well-formed OpenAPI 3.1', () => {
    const doc = parseYaml(readFileSync(specPath, 'utf8')) as {
      openapi?: string
      info?: { title?: string; version?: string }
      paths?: Record<string, Record<string, { responses?: unknown }>>
    }
    expect(doc.openapi, 'openapi version field').toMatch(/^3\.1\./)
    expect(doc.info?.title, 'info.title').toBeTruthy()
    expect(doc.info?.version, 'info.version').toBeTruthy()
    expect(doc.paths && Object.keys(doc.paths).length, 'paths present').toBeGreaterThan(0)
    const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'])
    const missing: string[] = []
    for (const [path, ops] of Object.entries(doc.paths!)) {
      for (const [method, op] of Object.entries(ops)) {
        if (!METHODS.has(method)) continue
        if (!op || typeof op !== 'object' || !('responses' in op) || !op.responses) missing.push(`${method.toUpperCase()} ${path}`)
      }
    }
    expect(missing, `operations without responses: ${missing.join(', ')}`).toEqual([])
  })

  // Catches malformed content the structural check misses (e.g. unquoted commas in a flow mapping).
  // Warnings such as a missing operationId are checked by the next test.
  it('the spec passes a real OpenAPI validator (redocly core) with zero errors', async () => {
    const { createConfig, lintFromString } = await import('@redocly/openapi-core')
    const config = await createConfig({ extends: ['minimal'] })
    const problems = await lintFromString({ source: readFileSync(specPath, 'utf8'), absoluteRef: specPath, config })
    const errors = problems.filter((p) => p.severity === 'error')
    expect(
      errors.map((e) => `${e.ruleId}: ${e.message} @ ${e.location?.[0]?.pointer ?? '?'}`),
      'redocly error-severity problems',
    ).toEqual([])
  })

  // Conventions the validator reports only as warnings. Checked here so a failure names the operation.
  it('every operation carries an operationId, tags, a 4xx and the shared error response', () => {
    const doc = parseYaml(readFileSync(specPath, 'utf8')) as Record<string, any>
    const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'])
    const ids = new Map<string, string>()
    const noId: string[] = []
    const noTags: string[] = []
    const no4xx: string[] = []
    const noDefault: string[] = []
    const dupes: string[] = []
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      for (const [method, op] of Object.entries(item as Record<string, any>)) {
        if (!METHODS.has(method)) continue
        const where = `${method.toUpperCase()} ${path}`
        if (!op?.operationId) noId.push(where)
        else if (ids.has(op.operationId)) dupes.push(`${op.operationId} (${ids.get(op.operationId)} and ${where})`)
        else ids.set(op.operationId, where)
        if (!Array.isArray(op?.tags) || op.tags.length === 0) noTags.push(where)
        const codes = Object.keys(op?.responses ?? {})
        if (!codes.some((c) => /^4\d\d$/.test(c))) no4xx.push(where)
        if (op?.responses?.default?.$ref !== '#/components/responses/Error') noDefault.push(where)
      }
    }
    expect(noId, `operations without an operationId: ${noId.join(', ')}`).toEqual([])
    expect(dupes, `duplicate operationIds: ${dupes.join(', ')}`).toEqual([])
    expect(noTags, `operations without tags: ${noTags.join(', ')}`).toEqual([])
    expect(no4xx, `operations documenting no 4xx: ${no4xx.join(', ')}`).toEqual([])
    expect(noDefault, `operations not referencing the shared error response: ${noDefault.join(', ')}`).toEqual([])
    // and the tags the operations use must be declared at document level, so the reference renders grouped
    const declared = new Set((doc.tags ?? []).map((t: { name: string }) => t.name))
    const undeclared = [...new Set(Object.values(doc.paths ?? {}).flatMap((item: any) =>
      Object.entries(item as Record<string, any>).filter(([m]) => METHODS.has(m)).flatMap(([, op]) => op?.tags ?? []),
    ))].filter((t) => !declared.has(t))
    expect(undeclared, `tags used but not declared at document level: ${undeclared.join(', ')}`).toEqual([])
    expect(doc.info?.license?.identifier ?? doc.info?.license?.name).toBe('AGPL-3.0-only')
  })

  it('every documented path still exists in the source (no dead spec entries)', () => {
    const spec = readFileSync(specPath, 'utf8')
    const routes = new Set(extractRoutes().map((p) => p.replace(/:([A-Za-z]+)/g, '{$1}')))
    const dead: string[] = []
    for (const m of spec.matchAll(/^  (\/[^\s:]*):$/gm)) {
      if (!routes.has(m[1]!)) dead.push(m[1]!)
    }
    expect(dead, `spec paths with no matching route: ${dead.join(', ')}`).toEqual([])
  })
})
