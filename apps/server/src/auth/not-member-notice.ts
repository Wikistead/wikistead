// When an IdP authenticates someone who is not a member, the sign-in page shows the address the IdP
// asserted and offers to retry with another account. The details reach only the browser that completed
// the sign-in, via an HttpOnly cookie scoped to GET /auth/login-notice. The URL carries only
// `error=not_member`, so a shared URL never reveals an address.
import { randomBytes } from 'node:crypto'
import type IORedis from 'ioredis'
import type { FastifyRequest } from 'fastify'
import { isHttpsRequest } from './request-protocol.js'

export const NOT_MEMBER_NOTICE_TTL_S = 600

export interface NotMemberNotice {
  email: string | null
  name: string | null
  retry: { kind: 'oidc' | 'saml'; connectionId: string | null; returnTo: string }
}

const key = (tenantId: string, id: string) => `loginnotice:${tenantId}:${id}`

export const NOT_MEMBER_NOTICE_COOKIE = {
  name: 'wst_login_notice',
  options: (req: Pick<FastifyRequest, 'headers' | 'protocol'>) => ({
    httpOnly: true,
    secure: isHttpsRequest(req),
    sameSite: 'lax' as const,
    path: '/auth/login-notice',
    maxAge: NOT_MEMBER_NOTICE_TTL_S,
  }),
}

export async function saveNotMemberNotice(valkey: IORedis, tenantId: string, notice: NotMemberNotice): Promise<string> {
  const id = randomBytes(18).toString('base64url')
  await valkey.set(key(tenantId, id), JSON.stringify(notice), 'EX', NOT_MEMBER_NOTICE_TTL_S)
  return id
}

/** The notice plus the URL that retries with a different account. Null without a live cookie. */
export async function readNotMemberNotice(
  valkey: IORedis, tenantId: string, id: string | undefined,
): Promise<{ email: string | null; name: string | null; switchAccountUrl: string } | null> {
  if (!id || id.length > 64) return null
  const raw = await valkey.get(key(tenantId, id))
  if (!raw) return null
  let n: NotMemberNotice
  try { n = JSON.parse(raw) as NotMemberNotice } catch { return null }
  const qs = new URLSearchParams({ switchAccount: '1', returnTo: n.retry.returnTo || '/' })
  if (n.retry.kind === 'oidc' && n.retry.connectionId) qs.set('connection', n.retry.connectionId)
  const path = n.retry.kind === 'saml' ? '/auth/saml/login' : '/auth/login'
  return { email: n.email, name: n.name, switchAccountUrl: `${path}?${qs.toString()}` }
}

/**
 * The OIDC `prompt` that lets the person pick another account (OIDC Core §3.1.2.1). Google and
 * Microsoft offer an account chooser (`select_account`). Everything else gets `login`, the value every
 * certified provider must honour, which asks for credentials again instead of reusing the session.
 */
export function switchAccountPrompt(brand: string | null): 'select_account' | 'login' {
  return brand === 'google' || brand === 'microsoft' ? 'select_account' : 'login'
}
