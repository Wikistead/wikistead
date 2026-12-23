import { describe, it, expect, afterEach } from 'vitest'
import { registerActivityCollector, reportMemberActivity, resetActivityCollector } from '../activity/sink.js'
afterEach(() => resetActivityCollector())

describe('member activity hook', () => {
  it('passes the workspace and subject to a registered collector and never throws from it', () => {
    const seen: string[] = []
    registerActivityCollector({ memberActive: (t, s) => { seen.push(`${t}/${s}`); throw new Error('boom') } })
    expect(() => reportMemberActivity('t1', 'wacct_x')).not.toThrow()
    expect(seen).toEqual(['t1/wacct_x'])
  })
})
