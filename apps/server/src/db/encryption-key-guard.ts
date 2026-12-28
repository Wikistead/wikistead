// Refuse to start with an OIDC_SECRET_ENC_KEY that opens none of the secrets stored in the database.
// Otherwise the server starts, and single sign-on, authenticator codes, webhooks and AI providers fail one by one.
// Every text column named `*_enc` holds an `encryptSecret` value. They are read from the live catalog, so a
// new one is covered without being registered here. Read-only.
import type { Sql } from 'postgres'
import { captureError } from '@wikistead/hooks'
import { decryptSecret } from '../auth/secret-crypto.js'
import { readBoolEnv } from '../env-bool.js'

interface EncryptedColumn { name: string; column: string; table: string; perTenant: boolean }

/** The encrypted columns this role can read, in every schema (a promoted workspace has its own). */
export async function encryptedColumns(sql: Sql): Promise<EncryptedColumn[]> {
  return sql<EncryptedColumn[]>`
    SELECT c.relname || '.' || a.attname AS name, format('%I', a.attname) AS column,
           format('%I.%I', n.nspname, c.relname) AS table, c.relrowsecurity AS "perTenant"
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
    WHERE a.attname LIKE '%\\_enc' AND a.atttypid = 'text'::regtype AND NOT a.attisdropped
      AND has_schema_privilege(n.oid, 'USAGE') AND has_column_privilege(c.oid, a.attnum, 'SELECT')
    ORDER BY 1, 3`
}

export interface KeyCheck {
  opened: number
  /** How many values could not be decrypted, by table and column. */
  failed: Record<string, number>
}

const total = (check: KeyCheck) => Object.values(check.failed).reduce((sum, n) => sum + n, 0)

async function readSecrets(sql: Sql, limits: { perColumn: number; tenants: number } | null): Promise<KeyCheck> {
  return sql.begin('read only', async (tx) => {
    const check: KeyCheck = { opened: 0, failed: {} }
    const columns = await encryptedColumns(tx as unknown as Sql)
    const read = async (from: EncryptedColumn[]) => {
      if (from.length === 0) return
      const rows = await tx.unsafe<{ name: string; value: string }[]>(
        from.map((c) => `(SELECT '${c.name}' AS name, ${c.column} AS value FROM ${c.table} WHERE ${c.column} IS NOT NULL LIMIT ${limits?.perColumn ?? 'ALL'})`).join(' UNION ALL '),
      )
      for (const { name, value } of rows) {
        try {
          decryptSecret(value)
          check.opened++
        } catch { // error-capture: handled-by assertEncryptionKeyMatches, which reports the counts once
          check.failed[name] = (check.failed[name] ?? 0) + 1
        }
      }
    }
    await read(columns.filter((c) => !c.perTenant))
    // Row-level security shows this role one tenant at a time.
    const scoped = columns.filter((c) => c.perTenant)
    const tenants = await tx<{ id: string }[]>`SELECT id FROM tenants ORDER BY created_at, id LIMIT ${limits?.tenants ?? null}`
    for (const { id } of tenants) {
      if (!limits && check.opened > 0) break
      await tx`SELECT set_config('app.tenant_id', ${id}, true)`
      await read(scoped)
    }
    return check
  }) as Promise<KeyCheck>
}

export type KeyVerdict =
  | { kind: 'ok' }
  | { kind: 'wrong-key'; stored: number }
  | { kind: 'some-unreadable'; opened: number; failed: Record<string, number> }

/** Tries a bounded sample. Only when none of it opens does it read the rest, so one readable secret is enough to start. */
export async function judgeEncryptionKey(sql: Sql, limits = { perColumn: 20, tenants: 500 }): Promise<KeyVerdict> {
  const sample = await readSecrets(sql, limits)
  if (total(sample) === 0) return { kind: 'ok' }
  if (sample.opened > 0) return { kind: 'some-unreadable', ...sample }
  const all = await readSecrets(sql, null)
  if (all.opened > 0) return { kind: 'some-unreadable', ...all }
  return { kind: 'wrong-key', stored: total(all) }
}

/** Boot-time: exit 1 on a key that opens nothing. Report once when only some secrets are unreadable. */
export async function assertEncryptionKeyMatches(sql: Sql, report: typeof captureError = captureError): Promise<void> {
  if (readBoolEnv('WIKISTEAD_SKIP_ENCRYPTION_KEY_GUARD', process.env.WIKISTEAD_SKIP_ENCRYPTION_KEY_GUARD, { escapeHatch: true })) return
  const verdict = await judgeEncryptionKey(sql)
  if (verdict.kind === 'ok') return
  if (verdict.kind === 'wrong-key') {
    console.error(`FATAL: OIDC_SECRET_ENC_KEY does not match this database: none of the ${verdict.stored} secret(s) stored in it can be decrypted.`)
    console.error('Put the previous value of OIDC_SECRET_ENC_KEY back, then start the server again.')
    console.error('If that value is lost, see "If OIDC_SECRET_ENC_KEY is lost" in docs/self-hosting.md.')
    process.exit(1)
  }
  const where = Object.entries(verdict.failed).map(([name, n]) => `${name}: ${n}`).join(', ')
  const err = new Error(`Some stored secrets cannot be decrypted with OIDC_SECRET_ENC_KEY (${where}). They must be entered again.`)
  console.error(err.message)
  report(err, { worker: 'boot' })
}
