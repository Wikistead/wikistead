import { describe, it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { checkPasswordBlocklist, isCommonPasswordShape, breachLookupEnabled } from '../auth/password-blocklist.js'

const sha1 = (s: string) => createHash('sha1').update(s, 'utf8').digest('hex').toUpperCase()
const PW = 'correct-horse-battery-staple-7'

const rangeFetch = (body: (prefix: string) => string, calls: Array<{ url: string; headers: unknown }> = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers })
    return new Response(body(String(url).split('/').pop()!), { status: 200 })
  }) as unknown as typeof fetch

describe('local shapes (always on, no network)', () => {
  it.each(['password12345678', 'Password1234!', 'p@ssw0rd2024!!', 'qwertyuiop1234', 'iloveyou123456', 'aaaaaaaaaaaa', 'abcabcabcabc', '123456789012', 'qwertyuiopasdf', 'letmeinletmein'])(
    'refuses %s', (p) => expect(isCommonPasswordShape(p)).toBe(true))
  it.each([PW, 'plum fortress lantern 42', 'hunter-gather-quiet-river', '紫陽花の咲く丘で待ち合わせ'])(
    'lets %s through', (p) => expect(isCommonPasswordShape(p)).toBe(false))
  it('a common-shape hit never reaches the network', async () => {
    const f = vi.fn()
    expect(await checkPasswordBlocklist('password12345678', { env: { PASSWORD_BREACH_CHECK: 'on' }, fetchImpl: f as never })).toBe('common')
    expect(f).not.toHaveBeenCalled()
  })
})

describe('the Pwned Passwords range lookup', () => {
  it('sends only the 5-character prefix, asks for padding, and refuses a hit', async () => {
    const calls: Array<{ url: string; headers: unknown }> = []
    const h = sha1(PW)
    const f = rangeFetch(() => `${h.slice(5)}:4242\r\n0000000000000000000000000000000AAAA:0\r\n`, calls)
    expect(await checkPasswordBlocklist(PW, { env: { PASSWORD_BREACH_CHECK: 'on' }, fetchImpl: f })).toBe('breached')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://api.pwnedpasswords.com/range/${h.slice(0, 5)}`)
    expect(calls[0]!.url).not.toContain(h.slice(5))
    expect(calls[0]!.url).not.toContain(PW)
    expect(calls[0]!.headers).toMatchObject({ 'Add-Padding': 'true' })
  })

  it('ignores a padded row (count 0) for our own suffix and passes a clean range', async () => {
    const h = sha1(PW)
    expect(await checkPasswordBlocklist(PW, { env: { PASSWORD_BREACH_CHECK: 'on' }, fetchImpl: rangeFetch(() => `${h.slice(5)}:0\n`) })).toBe('ok')
    expect(await checkPasswordBlocklist(PW, { env: { PASSWORD_BREACH_CHECK: 'on' }, fetchImpl: rangeFetch(() => 'AAAA:3\n') })).toBe('ok')
  })

  it('a timeout lets the password through and logs a warning', async () => {
    const warn = vi.fn()
    const hang = ((_u: string, init?: RequestInit) => new Promise((_r, rej) => { init!.signal!.addEventListener('abort', () => rej(init!.signal!.reason)) })) as unknown as typeof fetch
    expect(await checkPasswordBlocklist(PW, { env: { PASSWORD_BREACH_CHECK: 'on' }, fetchImpl: hang, timeoutMs: 20, log: { warn } })).toBe('ok')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PW)
  })

  it('an error answer and a network failure both fail open, logged', async () => {
    const warn = vi.fn()
    const five = (async () => new Response('x', { status: 503 })) as unknown as typeof fetch
    const down = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    expect(await checkPasswordBlocklist(PW, { env: { PASSWORD_BREACH_CHECK: 'on' }, fetchImpl: five, log: { warn } })).toBe('ok')
    expect(await checkPasswordBlocklist(PW, { env: { PASSWORD_BREACH_CHECK: 'on' }, fetchImpl: down, log: { warn } })).toBe('ok')
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('makes no network call when off and follows the caller default when unset', async () => {
    const f = vi.fn(rangeFetch(() => ''))
    expect(await checkPasswordBlocklist(PW, { env: { PASSWORD_BREACH_CHECK: 'off' }, fetchImpl: f, lookupDefault: true })).toBe('ok')
    expect(await checkPasswordBlocklist(PW, { env: {}, fetchImpl: f })).toBe('ok')
    expect(f).not.toHaveBeenCalled()
    await checkPasswordBlocklist(PW, { env: {}, fetchImpl: f, lookupDefault: true })
    expect(f).toHaveBeenCalledTimes(1)
    expect(breachLookupEnabled({ PASSWORD_BREACH_CHECK: 'nonsense' }, true)).toBe(true)
  })
})
