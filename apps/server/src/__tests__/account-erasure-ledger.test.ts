// Every column that can hold a person's subject must be in ERASURE_COLUMNS (auth/account-erasure.ts).
// Checked against the live schema, including the runtime role's privileges.
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { ERASURE_COLUMNS, SUBJECT_COLUMN_RE } from '../auth/account-erasure.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
afterAll(async () => { await admin.end() })

// Workspace tables: row-level security, a tenant_id column, or the tenants table itself. Platform
// tables are out of scope for a workspace erasure.
async function textColumns(): Promise<string[]> {
  const rows = await admin<{ key: string }[]>`
    SELECT c.table_name || '.' || c.column_name AS key
      FROM information_schema.columns c
      JOIN pg_class cl ON cl.relname = c.table_name AND cl.relnamespace = 'public'::regnamespace AND cl.relkind = 'r'
     WHERE c.table_schema = 'public'
       -- Arrays of text too (a list of subjects or addresses is as much a place a person can be named as one value).
       AND (c.data_type IN ('text', 'character varying') OR (c.data_type = 'ARRAY' AND c.udt_name IN ('_text', '_varchar')))
       AND (cl.relrowsecurity OR c.table_name = 'tenants'
            OR EXISTS (SELECT 1 FROM information_schema.columns k
                        WHERE k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = 'tenant_id'))`
  return rows.map((r) => r.key)
}

describe('the erasure column ledger covers the schema', () => {
  it('every subject-shaped text column of the schema is in the ledger', async () => {
    const all = await textColumns()
    expect(all.length, 'the walk saw the schema').toBeGreaterThan(300)
    const shaped = all.filter((k) => SUBJECT_COLUMN_RE.test(k.slice(k.indexOf('.') + 1)))
    expect(shaped.length, 'the scan matched the columns it exists for').toBeGreaterThan(40)
    // Array columns are included.
    expect(shaped, 'the walk saw text[] columns').toContain('vouchers.recipients')
    const missing = shaped.filter((k) => !(k in ERASURE_COLUMNS))
    expect(missing, 'say what an erasure does with these (auth/account-erasure.ts ERASURE_COLUMNS)').toEqual([])
  })

  it('every ledger entry names a column that exists', async () => {
    const all = new Set(await textColumns())
    expect(Object.keys(ERASURE_COLUMNS).filter((k) => !all.has(k))).toEqual([])
  })

  it('the runtime role can carry out every fate: UPDATE for a tombstone, DELETE for a row', async () => {
    const refused: string[] = []
    for (const [key, f] of Object.entries(ERASURE_COLUMNS)) {
      const [table, column] = key.split('.') as [string, string]
      if (f.fate === 'tombstone') {
        const [r] = await admin<[{ ok: boolean }]>`SELECT has_column_privilege('app', ${`public.${table}`}, ${column}, 'UPDATE') AS ok`
        if (!r?.ok) refused.push(`UPDATE ${key}`)
      } else if (f.fate === 'delete') {
        const [r] = await admin<[{ ok: boolean }]>`SELECT has_table_privilege('app', ${`public.${table}`}, 'DELETE') AS ok`
        if (!r?.ok) refused.push(`DELETE ${table}`)
      }
    }
    expect(refused).toEqual([])
  })
})
