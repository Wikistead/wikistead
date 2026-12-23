// A cascade onto `attachments` leaves stored objects behind unless a delete path enqueues their purge.
// Each cascade edge into `attachments` is listed in ALLOWED with the path that enqueues that purge.
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
afterAll(async () => { await admin.end() })

type Db = ReturnType<typeof postgres>
/** One cascading foreign key: deleting a row of `parent` deletes rows of `child`. `edge` is its schema-independent identity. */
type Edge = { schema: string; name: string; parent: string; child: string; edge: string }

// Drop the schema qualifier so the same FK in `public` and a tenant namespace compares equal.
const normalize = (def: string): string => def.replace(/REFERENCES\s+(?:"?[\w]+"?\.)?("?\w+"?)/i, 'REFERENCES $1')

/** Every cascading FK on a path that ends at `attachments`, found by walking child to parent until nothing new is reached. */
async function cascadePathsToAttachments(db: Db): Promise<Edge[]> {
  const all = await db<{ schema: string; name: string; parent: string; child: string; definition: string }[]>`
    SELECT n.nspname AS schema, c.conname AS name, pt.relname AS parent, ct.relname AS child, pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      JOIN pg_class ct ON ct.oid = c.conrelid
      JOIN pg_class pt ON pt.oid = c.confrelid
      JOIN pg_namespace n ON n.oid = ct.relnamespace
     WHERE c.contype = 'f' AND c.confdeltype = 'c' AND ct.relkind = 'r' AND pt.relkind = 'r'
     ORDER BY n.nspname, c.conname`
  const found: Edge[] = []
  const schemas = [...new Set(all.map((r) => r.schema))]
  for (const schema of schemas) {
    const fks = all.filter((r) => r.schema === schema)
    const reached = new Set<string>(['attachments'])
    let grew = true
    while (grew) {
      grew = false
      for (const fk of fks) {
        if (!reached.has(fk.child)) continue
        if (!found.some((f) => f.schema === schema && f.name === fk.name)) {
          found.push({ schema, name: fk.name, parent: fk.parent, child: fk.child, edge: `${fk.parent} -> ${fk.child}: ${normalize(fk.definition)}` })
          grew = true
        }
        if (!reached.has(fk.parent)) { reached.add(fk.parent); grew = true }
      }
    }
  }
  return found
}

// Cascade edges into attachments whose storage cleanup is handled, with the reason.
const ALLOWED: { edge: string; reason: string }[] = [
  {
    edge: 'pages -> attachments: FOREIGN KEY (tenant_id, page_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE',
    reason:
      'a page\'s attachments die with the page (005_attachments.sql). The paths that would orphan a stored object enqueue a storage purge from the same ' +
      'DELETE ... RETURNING that removes the row: physicalDeletePage (routes/pages.ts) and deleteSpace (routes/spaces.ts) delete attachments explicitly and enqueue each key ' +
      '(storage-purge-outbox.test.ts), and a namespace tenant never relies on this cascade (an explicit delete instead). Migration 135\'s tenant sweep manifest records the ' +
      'other half of the same fact ("attachments cascades from pages"). The cascade is the mechanism; those producers are what make it safe.',
  },
  {
    edge: 'pages -> pages: FOREIGN KEY (tenant_id, parent_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE',
    reason:
      'deleting a page deletes its whole subtree of child pages, and each of those pages\' attachments with it. physicalDeletePage (routes/pages.ts) targets the entire subtree ' +
      '(the page plus its descendants) and enqueues a storage purge for every attachment under it from its own DELETE ... RETURNING before deleting any page row, so the cascade ' +
      'from a parent to its children never runs ahead of a producer that has already enumerated the attachments below.',
  },
  {
    edge: 'spaces -> pages: FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id) ON DELETE CASCADE',
    reason:
      'deleting a space deletes every page in it, and with them their attachments. deleteSpace (routes/spaces.ts) deletes the attachments of every page in the space explicitly and ' +
      'enqueues a storage purge for each key from that DELETE ... RETURNING before it deletes the pages (a namespace tenant has no such cascade at all), so the space\'s permanent ' +
      'delete is a producer of the purge, not a silent cascade.',
  },
]

const unexpected = (found: Edge[]): Edge[] => found.filter((f) => !ALLOWED.some((a) => a.edge === f.edge))
const missing = (found: Edge[]): string[] => ALLOWED.map((a) => a.edge).filter((e) => !found.some((f) => f.edge === e))

describe('cascade paths into attachments', () => {
  it('only contains allowlisted edges', async () => {
    const found = await cascadePathsToAttachments(admin)
    console.log(`attachments-cascade: ${found.length} cascade edge(s) on paths into attachments enumerated (${ALLOWED.length} recorded): ${found.map((f) => f.edge).join(' | ')}`)
    expect(found.length, 'the catalog query found no cascade edges').toBeGreaterThan(0)
    expect(unexpected(found).map((f) => `${f.schema}.${f.name}: ${f.edge}`), 'cascade paths into attachments that are not in ALLOWED').toEqual([])
    expect(missing(found), 'ALLOWED edges that no longer exist').toEqual([])
  })

  it('gives every allowlist entry a reason and no duplicates', () => {
    for (const a of ALLOWED) expect(a.reason.length, a.edge).toBeGreaterThan(80)
    expect(ALLOWED.map((a) => a.edge)).toEqual([...new Set(ALLOWED.map((a) => a.edge))])
  })

  // Each case adds a cascade inside a rolled-back transaction. The lock timeout keeps a busy database
  // from hanging the test.
  class Rollback extends Error {}
  const inRolledBackTx = async (ddl: string[]): Promise<Edge[]> => {
    let during: Edge[] = []
    try {
      await admin.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '10s'`
        for (const stmt of ddl) await tx.unsafe(stmt)
        during = await cascadePathsToAttachments(tx as unknown as Db)
        throw new Rollback('roll back the scratch DDL')
      })
    } catch (e) {
      if (!(e instanceof Rollback)) throw e
    }
    return during
  }
  const backToRecorded = async () => {
    const after = await cascadePathsToAttachments(admin)
    expect(after.length, 'scratch DDL rolled back').toBe(ALLOWED.length)
    expect(unexpected(after)).toEqual([])
  }

  it('reports a new cascade FK on attachments', async () => {
    const during = await inRolledBackTx(['ALTER TABLE attachments ADD CONSTRAINT wks_scratch_fk FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE'])
    expect(during.length, 'new cascade found').toBe(ALLOWED.length + 1)
    expect(unexpected(during).map((f) => f.name), 'reported as unexpected').toEqual(['wks_scratch_fk'])
    await backToRecorded()
  })

  it('reports a new parent table that cascades into spaces', async () => {
    const during = await inRolledBackTx([
      'CREATE TABLE wks_scratch_folder (id text PRIMARY KEY)',
      'ALTER TABLE spaces ADD COLUMN wks_scratch_folder_id text REFERENCES wks_scratch_folder(id) ON DELETE CASCADE',
    ])
    expect(during.length).toBe(ALLOWED.length + 1)
    const extra = unexpected(during)
    expect(extra.map((f) => `${f.parent} -> ${f.child}`), 'the folder -> spaces edge').toEqual(['wks_scratch_folder -> spaces'])
    await backToRecorded()
  })

  it('reports a new parent table that cascades into pages', async () => {
    const during = await inRolledBackTx([
      'CREATE TABLE wks_scratch_parent (id text PRIMARY KEY)',
      'ALTER TABLE pages ADD COLUMN wks_scratch_parent_id text REFERENCES wks_scratch_parent(id) ON DELETE CASCADE',
    ])
    expect(unexpected(during).map((f) => `${f.parent} -> ${f.child}`)).toEqual(['wks_scratch_parent -> pages'])
    await backToRecorded()
  })

  it('reports cascades transitively', async () => {
    const during = await inRolledBackTx([
      'CREATE TABLE wks_scratch_org (id text PRIMARY KEY)',
      'CREATE TABLE wks_scratch_folder (id text PRIMARY KEY, org_id text REFERENCES wks_scratch_org(id) ON DELETE CASCADE)',
      'ALTER TABLE spaces ADD COLUMN wks_scratch_folder_id text REFERENCES wks_scratch_folder(id) ON DELETE CASCADE',
    ])
    expect(unexpected(during).map((f) => `${f.parent} -> ${f.child}`).sort()).toEqual(['wks_scratch_folder -> spaces', 'wks_scratch_org -> wks_scratch_folder'])
    await backToRecorded()
  })

  it('ignores a foreign key that does not cascade', async () => {
    const during = await inRolledBackTx([
      'CREATE TABLE wks_scratch_soft (id text PRIMARY KEY)',
      'ALTER TABLE spaces ADD COLUMN wks_scratch_soft_id text REFERENCES wks_scratch_soft(id) ON DELETE SET NULL',
    ])
    expect(unexpected(during)).toEqual([])
    await backToRecorded()
  })
})
