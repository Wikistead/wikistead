import { describe, it, expect } from 'vitest'
import { EVENT_CATALOG, renderEventsMarkdown } from '@wikistead/events'
// Pass the server's egress rules. Without them the page would claim every event is delivered.
import { EGRESS } from '../webhooks/egress.js'

describe('domain events doc', () => {
  it('every catalogued event has a non-empty description', () => {
    const entries = Object.entries(EVENT_CATALOG)
    expect(entries.length).toBeGreaterThan(20)
    for (const [type, desc] of entries) expect(desc, type).toBeTruthy()
  })

  it('render is deterministic and lists representative events', () => {
    const a = renderEventsMarkdown(EGRESS)
    expect(a).toBe(renderEventsMarkdown(EGRESS))
    for (const t of ['page.created', 'member.added', 'scim_token.created', 'tenant.plan_changed']) {
      expect(a).toContain(`\`${t}\``)
    }
    expect(a).toContain('AUTO-GENERATED')
    // The page also says whether each event is sent to webhooks.
    expect(a, 'an event excluded from egress is marked').toContain('| `auth.success` |')
    expect(a.split('\n').find((l) => l.startsWith('| `auth.success` |')), 'auth.success is not sent').toMatch(/\| No \|$/)
    expect(a.split('\n').find((l) => l.startsWith('| `member.locked` |')), 'a redacted event names the omitted field').toMatch(/without `identifier`/)
  })
})
