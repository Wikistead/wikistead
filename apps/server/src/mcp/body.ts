import type { FastifyInstance } from 'fastify'
import { checkNotation, planFrontmatterTags, type NotationWarning } from '@wikistead/macro-render'
import { check } from '@wikistead/authz'
import { docName } from '@wikistead/types'
import { activeExtensions, macroNamesOf } from '@wikistead/extensions'
import type { Sql } from 'postgres'
import { loadExtensionState } from '../extensions/state.js'
import type { McpPrincipal } from '../auth/mcp-request-auth.js'
import { CollabUnavailableError, mcpEditDraft, type McpEditDispatch, type McpEditResult } from '../collab-mcpedit.js'
import { extractFrontmatterTags } from '../routes/pages.js'
import { toolError } from './tool.js'

// Cap a single draft edit at 256k characters. The collab pod enforces it again.
export const MAX_BODY_CHARS = 256_000

/**
 * Apply one edit to a page's draft. A collab pod applies it to the page's Y.Text. `edit` is checked
 * here before dispatch and again by the pod.
 */
export async function editBody(
  app: FastifyInstance, principal: McpPrincipal, pageId: string, edit: Omit<McpEditDispatch, 'user' | 'tenant' | 'sizeCap'>,
): Promise<McpEditResult> {
  if (edit.content.length > MAX_BODY_CHARS) throw toolError('content is too large')
  const user = `user:${principal.sub}`
  if (!(await check(app.fga, user, 'edit', { type: 'page', id: pageId }))) throw toolError('cannot edit that page')
  let result
  try {
    result = await mcpEditDraft(app.valkey, docName(principal.tenantId, pageId), { ...edit, user, tenant: principal.tenantId, sizeCap: MAX_BODY_CHARS })
  } catch (e) {
    // Its message names the actual condition (no pod, ack timeout, open-document cap).
    if (e instanceof CollabUnavailableError) throw toolError(e.message)
    throw e
  }
  if (!result.ok) throw toolError(result.error === 'forbidden' ? 'cannot edit that page' : result.error ?? 'edit failed')
  return result
}

// ── Notation warnings ────────────────────────────────────────────────────────────────────────────

const MAX_WARNINGS = 20

/** The warnings as text to append to a tool's answer: empty when there is nothing to say. */
export function warningsText(warnings: NotationWarning[]): string {
  if (!warnings.length) return ''
  const more = warnings.length - MAX_WARNINGS
  return [
    '\nnotation warnings (see get_syntax_reference):',
    ...warnings.slice(0, MAX_WARNINGS).map((w) => `- line ${w.line}: ${w.message}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join('\n')
}

/**
 * The macro names this workspace's extensions add: a block of an extension that runs here is
 * not "unknown". Switched-off, revoked and shadowed extensions are left out, the same set get_syntax_reference lists.
 */
export async function extensionMacroNames(sql: Sql): Promise<string[]> {
  return activeExtensions(await loadExtensionState(sql)).flatMap((a) => macroNamesOf(a.manifest))
}

/** What an edit brought in: a problem the draft had before is not the caller's, and diff_page still lists it. */
export function newWarnings(result: McpEditResult, extraNames: readonly string[] = []): NotationWarning[] {
  const old = checkNotation(result.before ?? '', extraNames).map((w) => w.message)
  return checkNotation(result.after ?? '', extraNames).filter((w) => {
    const at = old.indexOf(w.message)
    if (at === -1) return true
    old.splice(at, 1)
    return false
  })
}

/** Tags as the page's index will read them back. A tag it would read differently (a comma, say) is refused by name. */
export function cleanTags(raw: string[]): string[] {
  const tags = [...new Map(raw.map((t) => t.trim()).filter(Boolean).map((t) => [t.toLowerCase(), t])).values()]
  const read = new Set(extractFrontmatterTags(planFrontmatterTags('', tags).insert).map((t) => t.display))
  const bad = tags.find((t) => !read.has(t))
  if (bad !== undefined) throw toolError(`"${bad.slice(0, 100)}" cannot be a tag`)
  return tags
}
