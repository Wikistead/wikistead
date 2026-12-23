// Assertions are on the serialized event, so a leak through any field fails.
import { describe, it, expect } from 'vitest'
import { redactEvent, initErrorTracking, captureError, errorTrackingEnabled } from '@wikistead/hooks'

const SHARE_TOKEN = 'Zk3Fq9LmNpR7sTuVwXyAbCdEfGhJkMnP'
const BEARER = 'abc123.def456-ghi789_jkl'
const COOKIE = 'wks_session=s3cr3t-session-value'

function hostile() {
  return {
    message: 'login failed for alice@example.com with Authorization: Bearer ' + BEARER,
    exception: { values: [{ type: 'Error', value: `bad link https://acme.example.com/s/${SHARE_TOKEN}?token=${SHARE_TOKEN} for bob@example.org` }] },
    request: {
      method: 'POST',
      url: `https://acme.example.com/s/${SHARE_TOKEN}/pages?token=${SHARE_TOKEN}&x=1`,
      query_string: `token=${SHARE_TOKEN}`,
      cookies: { wks_session: 's3cr3t-session-value' },
      headers: { cookie: COOKIE, authorization: `Bearer ${BEARER}` },
      data: { title: 'Quarterly plan', body: 'page content here', email: 'carol@example.com' },
    },
    user: { id: 'u1', email: 'dave@example.com', ip_address: '203.0.113.9' },
    breadcrumbs: [{ message: `GET /s/${SHARE_TOKEN}` }],
    extra: { note: 'mail eve@example.com', authorization: `Bearer ${BEARER}` },
    tags: { tenant_id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', service: 'server' },
  }
}

describe('error report redactor', () => {
  it('removes cookie, Bearer token, email and share token from every field', () => {
    const out = JSON.stringify(redactEvent(hostile() as never))
    for (const leak of ['s3cr3t-session-value', BEARER, SHARE_TOKEN, 'alice@example.com', 'bob@example.org', 'carol@example.com', 'dave@example.com', 'eve@example.com', '203.0.113.9', 'page content here', 'Quarterly plan']) {
      expect(out, `leaked: ${leak}`).not.toContain(leak)
    }
  })

  it('removes an IP address quoted in the error text, and only an address', () => {
    const say = (t: string) => (redactEvent({ message: t, exception: { values: [{ type: 'Error', value: t }] } } as never) as { message: string }).message
    for (const ip of ['203.0.113.9', '2001:db8:1512::77', '2001:db8:1:2:3:4:5:6', '2001:DB8::9', 'fe80::1', '1:2:3:4:5:6:203.0.113.9', '::ffff:203.0.113.9', '::1']) {
      for (const t of [`connect ECONNREFUSED ${ip}:443`, `ip:${ip}`, `ip:${ip}:443 - Local (${ip}:0)`, `failed at ${ip}.`, `refused ${ip}`, `connect to [${ip}]:443 failed`, `client=${ip}, retry`, `${ip}`]) {
        expect(say(t), t).not.toContain(ip)
        expect(say(t), t).toContain('[redacted]')
        expect(say(t), `part of the address survives in: ${say(t)}`).not.toMatch(/2001|db8|fe80|ffff|\d\.\d/i)
      }
    }
    expect(say('connect ECONNREFUSED 203.0.113.9:5432')).toBe('connect ECONNREFUSED [redacted]:5432')
    for (const t of ['at 12:34:56 on 2026-12-22', 'node v22.1.0 failed', 'std::vector', 'std::decay', 'took 1:02:03.5', 'page:view:denied', '999.1.2.3']) expect(say(t)).toBe(t)
    const started = performance.now()
    say('a:'.repeat(100_000))
    expect(performance.now() - started, 'a hostile run must not be slow').toBeLessThan(1000)
  })

  it('keeps the method, path-only URL, error type and opaque tenant tag', () => {
    const e = redactEvent(hostile() as never) as ReturnType<typeof hostile>
    expect(e.request).toEqual({ method: 'POST', url: 'https://acme.example.com/s/:token/pages' })
    expect(e.exception.values[0]?.type).toBe('Error')
    expect(e.tags.tenant_id).toBe('3f2504e0-4f89-41d3-9a0c-0305e82c3301')
    expect(e.user).toBeUndefined()
    expect(e.breadcrumbs).toEqual([])
  })
})

describe('error tracking off switch', () => {
  it('with no DSN nothing is initialised and capture is a silent no-op', async () => {
    const lines: string[] = []
    expect(await initErrorTracking({ service: 'server', dsn: undefined, log: (m) => lines.push(m) })).toBe(false)
    expect(errorTrackingEnabled()).toBe(false)
    expect(() => captureError(new Error('x'), { tenantId: 't' })).not.toThrow()
    expect(lines.join('\n')).toMatch(/disabled: SENTRY_DSN is unset/)
  })
})
