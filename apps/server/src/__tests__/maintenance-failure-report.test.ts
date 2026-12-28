// A maintenance command that cannot do its work says so instead of counting it as done.
import { describe, it, expect } from 'vitest'
import type postgres from 'postgres'
import { inspectLoginMethods } from '../scripts/login-methods.js'

describe('the sign-in method report', () => {
  it('fails instead of reading a failed SAML query as SAML being off', async () => {
    const sql = (async (strings: TemplateStringsArray) => {
      const text = strings.join('?')
      if (text.includes('tenant_saml')) throw new Error('query failed')
      return text.includes('FROM tenants') ? [{ id: 't', plan: 'free' }] : []
    }) as unknown as postgres.Sql
    await expect(inspectLoginMethods(sql, { slug: 'x' })).rejects.toThrow('query failed')
  })
})
