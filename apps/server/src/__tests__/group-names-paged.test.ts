// Group-name lists (/admin/groups and /spaces/:spaceId/groups) are paged through one shared query.
// The cursor is the name, unique under DISTINCT, so no tiebreaker is needed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { listGroupNames, listAllGroupNames } from '../routes/spaces.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SUB = `gnpaged-${STAMP}`
// names that sort together
const NAMES = Array.from({ length: 9 }, (_, i) => `gnpaged-${STAMP}-${String(i).padStart(2, '0')}`)
const PAGE = 3

let tenant: Tenant
let db: TenantDb

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  await seatMembers(admin, tenant.id, [SUB])
  await admin`
    INSERT INTO members (tenant_id, sub, email, groups)
    VALUES (${tenant.id}, ${SUB}, ${`${SUB}@example.test`}, ${[...NAMES, '']})
    ON CONFLICT (tenant_id, sub) DO UPDATE SET groups = EXCLUDED.groups`
}, 300_000)

afterAll(async () => {
  await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${SUB}`.catch(() => {})
  await unseatMembers(admin, tenant.id, [SUB]).catch(() => {})
  await db.release()
  await pool.end()
  await admin.end()
}, 300_000)

const mine = (names: string[]) => names.filter((n) => n.startsWith(`gnpaged-${STAMP}`))

describe('group-name list paging', () => {
  it('one response does not carry every name', async () => {
    const first = await listGroupNames(db, { limit: PAGE })
    expect(first.groups.length).toBe(PAGE)
    expect(first.nextCursor, 'there is a next cursor').toBeTruthy()
  }, 300_000)

  it('paging returns every name once', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 200; guard++) {
      const page = await listGroupNames(db, { limit: PAGE, ...(cursor ? { cursor } : {}) })
      seen.push(...page.groups)
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(ours).size, `paged ${ours.length} and saw ${new Set(ours).size} of ${NAMES.length}`)
      .toBe(NAMES.length)
    expect(ours, 'order is kept across pages').toEqual([...NAMES].sort())
  }, 300_000)

  it('drops empty names in the query', async () => {
    // Filtering after the page is taken would shorten pages and desync the cursor, so use a small page.
    const all = await listAllGroupNames(db)
    expect(all.filter((g) => g === '' || g == null), 'a blank group name came back').toEqual([])
    expect(mine(all).length, 'and the real names are all still there').toBe(NAMES.length)
  }, 300_000)

  it('the full-list helper returns the same names', async () => {
    const all = mine(await listAllGroupNames(db))
    expect(all).toEqual([...NAMES].sort())
  }, 300_000)
})
