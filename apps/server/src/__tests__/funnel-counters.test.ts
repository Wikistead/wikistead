// Funnel counters: nothing is counted by default, and the table holds only a date
// and two counts.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import {
  reportLinkVisit, registerFunnelCollector, resetFunnelCollector, funnelRegistered,
} from '../funnel/sink.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)

afterEach(() => resetFunnelCollector())
afterAll(async () => { await admin.end(); await pool.end() }, 30_000)

describe('funnel counters', () => {
  it('by default reporting is a no-op and nothing is registered', () => {
    expect(funnelRegistered(), 'nothing registered by default').toBe(false)
    expect(() => { reportLinkVisit() }).not.toThrow()
  })

  it('once registered, each report reaches the collector exactly once', () => {
    let visits = 0
    registerFunnelCollector({ linkVisit: () => { visits++ } })
    reportLinkVisit()
    reportLinkVisit()
    expect(visits).toBe(2)
  })

  it('a collector that throws cannot break the product', () => {
    registerFunnelCollector({
      linkVisit: () => { throw new Error('collector down') },
    })
    // A failing counter must not break share-link exchange.
    expect(() => { reportLinkVisit() }).not.toThrow()
  })

  it('the table holds a date and two counts, and nothing else', async () => {
    const cols = await admin<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'funnel_daily' ORDER BY column_name`
    expect(cols.map((c) => c.column_name)).toEqual(['day', 'link_visits', 'workspaces_created'])
  }, 30_000)
})
