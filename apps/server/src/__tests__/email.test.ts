import { describe, it, expect, afterEach } from 'vitest'
import { resolveEmailDriver, SmtpEmailDriver, NoopEmailDriver } from '../email/index.js'

// Mailpit's address comes from env because the test stack uses its own port.
const MAILPIT_API = process.env.MAILPIT_API_URL ?? 'http://localhost:8025/api/v1'

describe('resolveEmailDriver', () => {
  const saved = process.env.SMTP_HOST
  afterEach(() => { if (saved === undefined) delete process.env.SMTP_HOST; else process.env.SMTP_HOST = saved })

  it('returns the SMTP driver when SMTP_HOST is set, the no-op driver otherwise', () => {
    process.env.SMTP_HOST = 'localhost'
    expect(resolveEmailDriver()).toBeInstanceOf(SmtpEmailDriver)
    delete process.env.SMTP_HOST
    expect(resolveEmailDriver()).toBeInstanceOf(NoopEmailDriver)
  })
})

describe('SmtpEmailDriver (real SMTP via Mailpit)', () => {
  it('delivers an email that Mailpit captures', async () => {
    await fetch(`${MAILPIT_API}/messages`, { method: 'DELETE' }) // clear
    // SMTP port from env, matching MAILPIT_API_URL.
    const driver = new SmtpEmailDriver({ host: process.env.SMTP_HOST ?? 'localhost', port: Number(process.env.SMTP_PORT ?? 1025), secure: false, from: 'wikistead <test@wikistead.local>' })
    const to = `p13-${Date.now()}@example.test`
    await driver.send({ to, subject: 'P1.3 email check', html: '<p>hello</p>', text: 'hello' })

    // Mailpit processes synchronously, and a brief poll covers any lag.
    let msg: { To: { Address: string }[]; Subject: string } | undefined
    for (let i = 0; i < 10 && !msg; i++) {
      const r = await fetch(`${MAILPIT_API}/messages`)
      const body = (await r.json()) as { messages: { To: { Address: string }[]; Subject: string }[] }
      msg = body.messages.find((m) => m.To.some((t) => t.Address === to))
      if (!msg) await new Promise((res) => setTimeout(res, 100))
    }
    expect(msg, 'email delivered to Mailpit').toBeTruthy()
    expect(msg!.Subject).toBe('P1.3 email check')
  })
})

describe('NoopEmailDriver (degrade)', () => {
  it('send is a no-op and never throws', async () => {
    await expect(new NoopEmailDriver().send({ to: 'x@y.test', subject: 's', html: '', text: '' })).resolves.toBeUndefined()
  })
})
