// Values spliced into a template must not be read as String.replace patterns (`$&`, `$'`, `` $` ``, `$$`).
import { describe, it, expect } from 'vitest'
import { injectShellHead } from '../routes/public-shell.js'
import { readTenantUrlTemplate } from '../auth/tenant-url-template.js'

const HOSTILE = ['a$&b', "a$'b", 'a$`b', 'a$$b', 'a$1b']

describe('template splices keep $-sequences literal', () => {
  for (const v of HOSTILE) {
    it(`injectShellHead keeps ${v} in the page head`, () => {
      const out = injectShellHead('<html><head></head><body></body></html>', `<title>${v}</title>`)
      expect(out).toBe(`<html><head><title>${v}</title></head><body></body></html>`)
    })
    it(`the tenant URL template renders ${v} as the slug`, () => {
      const t = readTenantUrlTemplate('https://{slug}.example.test')
      expect(t.ok).toBe(true)
      if (t.ok) expect(t.render(v)).toBe(`https://${v}.example.test`)
    })
  }
})
