// Body edits for the MCP `edit_body` tool. Each operation becomes one delete range plus one insert,
// applied in a single Y.Text transaction so concurrent edits merge. Pure (no Yjs, no I/O).
//
// Operations a model can use (there is no full-body replace):
//   - append:          add a block at the end.
//   - replace_section: replace a heading's section, up to the next heading of the same or higher level.
//                      The new markdown includes the heading line if one should remain.
//   - insert_before / insert_after: add markdown before a heading or after its section.
//   - set_tags:        replace only the frontmatter `tags:` entry.
//
// `restore_draft` replaces the whole document with an earlier snapshot. It backs the assistant panel's
// undo and is not in any tool schema, so a model cannot pick it.

import { findSectionsByTitle, planFrontmatterTags, type MdSection } from '@wikistead/macro-render'

export type EditOp =
  | { op: 'append'; content: string }
  | { op: 'replace_section'; heading: string; content: string; occurrence?: number }
  | { op: 'insert_before' | 'insert_after'; heading: string; content: string; occurrence?: number }
  | { op: 'set_tags'; tags: string[] }
  | { op: 'restore_draft'; content: string }

// The JSON payload published on `wks:mcpedit:<docName>`. It carries content, so it includes the
// tenant, the principal (re-checked by the collab pod) and a size cap.
export interface McpEditRequest {
  reqId: string
  tenant: string
  user: string // "user:<sub>"
  op: EditOp
  sizeCap: number
}

// Throws EditApplyError on any malformed field or an oversized body.
export function parseMcpEditRequest(raw: string): McpEditRequest {
  let j: unknown
  try { j = JSON.parse(raw) } catch { throw new EditApplyError('malformed request') }
  if (!j || typeof j !== 'object') throw new EditApplyError('malformed request')
  const o = j as Record<string, unknown>
  const reqId = o.reqId, tenant = o.tenant, user = o.user, opName = o.op, content = o.content, sizeCap = o.sizeCap
  if (typeof reqId !== 'string' || !reqId) throw new EditApplyError('missing reqId')
  if (typeof tenant !== 'string' || !tenant) throw new EditApplyError('missing tenant')
  if (typeof user !== 'string' || !user.startsWith('user:')) throw new EditApplyError('missing user')
  if (typeof content !== 'string') throw new EditApplyError('missing content')
  if (typeof sizeCap !== 'number' || sizeCap <= 0) throw new EditApplyError('missing sizeCap')
  if (content.length > sizeCap) throw new EditApplyError('content exceeds size limit')
  let op: EditOp
  if (opName === 'append') op = { op: 'append', content }
  else if (opName === 'replace_section' || opName === 'insert_before' || opName === 'insert_after') {
    if (typeof o.heading !== 'string' || !o.heading.trim()) throw new EditApplyError(`heading is required for ${opName}`)
    op = { op: opName, heading: o.heading, content, ...occurrenceOf(o) }
  } else if (opName === 'set_tags') {
    if (!Array.isArray(o.tags) || o.tags.some((t) => typeof t !== 'string')) throw new EditApplyError('tags are required for set_tags')
    if ((o.tags as string[]).join('').length > sizeCap) throw new EditApplyError('content exceeds size limit')
    op = { op: 'set_tags', tags: o.tags as string[] }
  } else if (opName === 'restore_draft') {
    // Empty content is valid: undoing the first edit of a blank page.
    op = { op: 'restore_draft', content }
  } else throw new EditApplyError('unknown op')
  return { reqId, tenant, user, op, sizeCap }
}

function occurrenceOf(o: Record<string, unknown>): { occurrence?: number } {
  if (o.occurrence === undefined) return {}
  if (!Number.isInteger(o.occurrence) || (o.occurrence as number) < 1) throw new EditApplyError('occurrence must be a whole number from 1')
  return { occurrence: o.occurrence as number }
}

export interface EditPlan {
  from: number // offset where the edit starts
  deleteCount: number // characters to delete at `from` (0 for a pure insert)
  insert: string // text to insert at `from`
}

// A failure shown to the tool caller (e.g. section not found). Must not leak internals.
export class EditApplyError extends Error {}

// Uses the shared section parser, so a `#` inside a code fence is not a heading and an edit never
// splits a `:::` block. An ambiguous heading is refused until the caller passes `occurrence`.
function targetSection(current: string, heading: string, occurrence?: number): MdSection {
  if (!heading.trim()) throw new EditApplyError('heading is required')
  const hits = findSectionsByTitle(current, heading)
  if (hits.length === 0) throw new EditApplyError(`section not found: ${heading}`)
  if (occurrence === undefined) {
    if (hits.length > 1) throw new EditApplyError(`${hits.length} sections have the heading "${heading}"; pass occurrence (1 to ${hits.length}) to choose one`)
    return hits[0]!
  }
  const hit = hits[occurrence - 1]
  if (!hit) throw new EditApplyError(`occurrence must be between 1 and ${hits.length} for the heading "${heading}"`)
  return hit
}

export function planBodyEdit(current: string, op: EditOp): EditPlan {
  if (op.op === 'restore_draft') {
    return { from: 0, deleteCount: current.length, insert: op.content }
  }
  if (op.op === 'append') {
    const content = op.content
    if (!content.trim()) throw new EditApplyError('content is empty')
    // Separate from existing content by a blank line.
    const trimmedEnd = current.replace(/\s+$/, '')
    const insert = trimmedEnd.length === 0 ? content : `\n\n${content}`
    return { from: trimmedEnd.length, deleteCount: current.length - trimmedEnd.length, insert }
  }
  if (op.op === 'set_tags') return planFrontmatterTags(current, op.tags)
  // replace_section, insert_before, insert_after
  if (!op.heading.trim()) throw new EditApplyError('heading is required')
  if (!op.content.trim()) throw new EditApplyError('content is empty')
  const { from, to } = targetSection(current, op.heading, op.occurrence)
  // End with a blank line (unless at EOF) so the text never fuses into the next heading or fence.
  let insert = op.content.replace(/\s+$/, '')
  if (op.op !== 'replace_section') {
    // A pure insertion, in its own paragraph: the text before it may end without a blank line.
    const at = op.op === 'insert_before' ? from : to
    const before = current.slice(0, at)
    const gap = !before || /\n[ \t]*\r?\n$/.test(before) ? '' : before.endsWith('\n') ? '\n' : '\n\n'
    return { from: at, deleteCount: 0, insert: gap + insert + (at < current.length ? '\n\n' : '') }
  }
  if (to < current.length) insert += '\n\n'
  return { from, deleteCount: to - from, insert }
}
