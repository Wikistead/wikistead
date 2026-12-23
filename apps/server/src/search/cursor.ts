import { createHmac, timingSafeEqual } from 'node:crypto'

// Opaque, signed pagination cursor. It carries a scan offset, HMAC-bound to the tenant, principal and
// query it was issued for, so it cannot be altered or reused elsewhere. Any verification failure restarts
// from offset 0 without an error. FGA still filters every hit, so an offset alone cannot expose anything.

export interface CursorScope {
  tenantId: string
  principal: string
  q: string
  spaceId?: string
}

// Falls back to GUEST_TOKEN_SECRET so no new required variable is needed.
const secret = (): string => process.env.SEARCH_CURSOR_SECRET || process.env.GUEST_TOKEN_SECRET || ''

// NUL-joined scope so the cursor is bound to exactly this query for this principal in this tenant.
function scopeKey(ctx: CursorScope): string {
  return `${ctx.tenantId}\x00${ctx.principal}\x00${ctx.q}\x00${ctx.spaceId ?? ''}`
}

function mac(ctx: CursorScope, offset: number): string {
  return createHmac('sha256', secret()).update(`${scopeKey(ctx)}\x00${offset}`).digest('base64url')
}

export function encodeCursor(offset: number, ctx: CursorScope): string {
  return `${Buffer.from(String(offset), 'utf8').toString('base64url')}.${mac(ctx, offset)}`
}

// Returns the resume offset, or 0 for a missing, malformed, altered or out-of-scope cursor.
export function decodeCursor(cursor: string | undefined, ctx: CursorScope): number {
  if (!cursor) return 0
  const dot = cursor.indexOf('.')
  if (dot <= 0 || dot === cursor.length - 1) return 0
  let offset: number
  try {
    offset = Number(Buffer.from(cursor.slice(0, dot), 'base64url').toString('utf8'))
  } catch {
    return 0
  }
  if (!Number.isInteger(offset) || offset <= 0) return 0
  const got = Buffer.from(cursor.slice(dot + 1))
  const want = Buffer.from(mac(ctx, offset))
  if (got.length !== want.length || !timingSafeEqual(got, want)) return 0 // tampered / wrong scope
  return offset
}
