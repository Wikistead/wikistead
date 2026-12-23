import { describe, it, expect, beforeEach } from 'vitest'
import {
  registerEmailDriver, registerEmailDriverResolver, registerEmailSuppressionCheck, resetEmailSuppressionForTests,
  resolveTenantEmailDriver, unwrapEmailDriver, isEmailSuppressedError, EmailSuppressedError, sesHeadersFor,
  type EmailDriver, type EmailMessage, type EmailKind,
} from '@wikistead/hooks'

const TENANT = '3f2a9c1e-7b4d-4e2a-9d51-0a6b8c4f1e77' // UUID, within the SES tag alphabet
const KINDS: EmailKind[] = ['invite', 'reset', 'notice']
const msg = (over: Partial<EmailMessage> = {}): EmailMessage => ({ to: 'Person@Example.test', subject: 's', html: '<p>h</p>', text: 't', ...over })

let sent: EmailMessage[]
const inner: EmailDriver = { send: async (m) => { sent.push(m) } }

beforeEach(() => {
  sent = []
  resetEmailSuppressionForTests()
  registerEmailDriverResolver(() => null)
  // @ts-expect-error deliberate reset of the boot-time slot
  registerEmailDriver(null)
})

describe('with no suppression check registered', () => {
  it('returns the resolved driver itself for every kind', () => {
    for (const kind of KINDS) expect(resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind }, inner)).toBe(inner)
    expect(resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free' }, inner)).toBe(inner)
  })

  it('and sends what it is given, headers and all, untouched', async () => {
    const m = msg({ headers: { 'List-Unsubscribe': '<https://x.test/u>' } })
    await resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind: 'invite' }, inner).send(m)
    expect(sent).toEqual([m])
  })
})

describe('with a check registered', () => {
  it.each(KINDS)('%s refuses a suppressed address before the provider without naming it', async (kind) => {
    registerEmailSuppressionCheck(async () => true)
    const driver = resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind }, inner)
    const err = await driver.send(msg()).catch((e: unknown) => e)
    expect(isEmailSuppressedError(err)).toBe(true)
    expect(err).toBeInstanceOf(EmailSuppressedError)
    expect((err as Error).message).not.toMatch(/example\.test/i)
    expect(sent, 'provider not contacted').toEqual([])
  })

  it('checks the trimmed, lower-cased address', async () => {
    const asked: string[] = []
    registerEmailSuppressionCheck(async (a) => { asked.push(a); return false })
    await resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind: 'invite' }, inner).send(msg({ to: '  First.Last+tag@Example.TEST ' }))
    expect(asked).toEqual(['first.last+tag@example.test'])
    expect(sent).toHaveLength(1)
  })

  it('an unsuppressed message is sent unchanged without a configuration set', async () => {
    registerEmailSuppressionCheck(async () => false)
    const m = msg()
    await resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind: 'invite' }, inner).send(m)
    expect(sent).toEqual([m])
    expect(sent[0]!.headers).toBeUndefined()
  })

  it.each(['invite', 'reset'] as const)('%s still sends on the request path when the check fails', async (kind) => {
    registerEmailSuppressionCheck(async () => { throw new Error('database unreachable') })
    await resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind }, inner).send(msg())
    expect(sent).toHaveLength(1)
  })

  it.each([['notice'], [undefined]] as const)('a failing check in the outbox drain (kind %s) fails the send for retry', async (kind) => {
    registerEmailSuppressionCheck(async () => { throw new Error('database unreachable') })
    const err = await resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', ...(kind ? { kind } : {}) }, inner).send(msg()).catch((e: unknown) => e)
    expect((err as Error).message).toBe('database unreachable')
    expect(isEmailSuppressedError(err), 'not a suppression').toBe(false)
    expect(sent).toEqual([])
  })

  it('suppression errors are recognised without instanceof (modules may be bundled separately)', () => {
    expect(isEmailSuppressedError({ code: 'EMAIL_SUPPRESSED' })).toBe(true)
    expect(isEmailSuppressedError(new Error('x'))).toBe(false)
    expect(isEmailSuppressedError(null)).toBe(false)
    expect(isEmailSuppressedError('EMAIL_SUPPRESSED')).toBe(false)
  })
})

describe('unwrapEmailDriver keeps the SCIM capability probe working', () => {
  class NoopLike implements EmailDriver { async send() {} }
  class RealLike implements EmailDriver { async send() {} }

  it.each([[NoopLike], [RealLike]])('a wrapped %o probes as the driver underneath, a bare one as itself', (Klass) => {
    const bare = new Klass()
    registerEmailSuppressionCheck(async () => false)
    const wrapped = resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind: 'notice' }, bare)
    expect(wrapped, 'wrapped').not.toBe(bare)
    expect(unwrapEmailDriver(wrapped)).toBe(bare)
    expect(unwrapEmailDriver(wrapped) instanceof Klass).toBe(true)
    expect(unwrapEmailDriver(bare)).toBe(bare)
  })
})

describe('the SES tag headers', () => {
  const withSet = (over: Record<string, string> | undefined) => sesHeadersFor(over, 'wks-events', { tenantId: TENANT, kind: 'invite' })

  it('adds exactly the configuration set and the tag, and keeps List-Unsubscribe', () => {
    expect(withSet({ 'List-Unsubscribe': '<https://x.test/u>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' })).toEqual({
      'List-Unsubscribe': '<https://x.test/u>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-SES-CONFIGURATION-SET': 'wks-events',
      'X-SES-MESSAGE-TAGS': `wks_t=${TENANT}, wks_k=invite`,
    })
  })

  it('drops incoming X-SES-* headers so callers cannot spoof a tenant tag', () => {
    const out = withSet({ 'x-ses-message-tags': 'wks_t=some-other-tenant, wks_k=invite', 'X-SES-CONFIGURATION-SET': 'evil', 'X-Ses-Source-Arn': 'arn', 'X-Other': 'kept' })
    expect(out['X-SES-MESSAGE-TAGS']).toBe(`wks_t=${TENANT}, wks_k=invite`)
    expect(out['X-SES-CONFIGURATION-SET']).toBe('wks-events')
    expect(Object.keys(out).filter((k) => /^x-ses-/i.test(k)).sort()).toEqual(['X-SES-CONFIGURATION-SET', 'X-SES-MESSAGE-TAGS'])
    expect(out['X-Other']).toBe('kept')
  })

  it('a tenant id outside the tag alphabet gets no tag but keeps the configuration set', () => {
    for (const bad of ['tenant dev', 'tenant,dev', 'テナント', 'a=b', '']) {
      const out = sesHeadersFor(undefined, 'wks-events', { tenantId: bad, kind: 'reset' })
      expect(out['X-SES-MESSAGE-TAGS'], JSON.stringify(bad)).toBeUndefined()
      expect(out['X-SES-CONFIGURATION-SET']).toBe('wks-events')
    }
  })

  it('reaches the provider per kind only when a configuration set is registered', async () => {
    registerEmailSuppressionCheck(async () => false, { configurationSet: 'wks-events' })
    for (const kind of KINDS) {
      await resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free', kind }, inner).send(msg({ headers: { 'List-Unsubscribe': '<u>' } }))
    }
    expect(sent.map((m) => m.headers!['X-SES-MESSAGE-TAGS'])).toEqual(KINDS.map((k) => `wks_t=${TENANT}, wks_k=${k}`))
    expect(sent.every((m) => m.headers!['List-Unsubscribe'] === '<u>')).toBe(true)
    // no kind means notice
    sent = []
    await resolveTenantEmailDriver({ tenantId: TENANT, plan: 'free' }, inner).send(msg())
    expect(sent[0]!.headers!['X-SES-MESSAGE-TAGS']).toBe(`wks_t=${TENANT}, wks_k=notice`)
  })
})

describe('SMTP header injection cannot add another tag header', () => {
  it('injected newlines in tenant-controlled fields add no X-SES-* header', async () => {
    const { default: nodemailer } = await import('nodemailer')
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' })
    const evil = 'x\r\nX-SES-MESSAGE-TAGS: wks_t=victim-tenant, wks_k=invite'
    const headers = sesHeadersFor(undefined, 'wks-events', { tenantId: TENANT, kind: 'invite' })
    const info = await transport.sendMail({
      from: `"${evil}" <noreply@example.test>`, to: `"${evil}" <a@example.test>`, subject: evil, text: 't', html: '<p>h</p>', headers,
    })
    const raw = (info as unknown as { message: Buffer }).message.toString('utf8')
    // MIME header names are case-insensitive (the library title-cases them) and long values are folded onto continuation lines.
    const head = raw.slice(0, raw.indexOf('\n\n')).replace(/\n[ \t]+/g, ' ')
    expect(head.match(/^x-ses-message-tags:/gim), 'one tag header').toHaveLength(1)
    expect(head).toMatch(new RegExp(`^x-ses-message-tags: wks_t=${TENANT}, wks_k=invite$`, 'im'))
    expect(head.match(/^x-ses-/gim), 'no extra X-SES headers').toHaveLength(2)
    expect(head.match(/^x-ses-configuration-set:/gim)).toHaveLength(1)
  })
})
