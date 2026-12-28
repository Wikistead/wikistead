// Migration runner. Connects as the admin role (DATABASE_ADMIN_URL) to execute
// DDL. Never run as the restricted app role: CREATE TABLE requires privileges
// the runtime role intentionally does not have.
import { readdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { chooseMigrationsDir } from './migrations-dir.js'
import { judgeRecordedChecksum, migrationChecksum, parseLegacyLedger, type LegacyChecksumLedger } from './db/migration-checksum.js'
import { requireAdminUrl } from './db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'
import {
  assertRoleLogin, checkOpenFgaUrl, checkRoleUrls, ensureOpenFgaRole, ensureRoles, EnsureRolesRefusal, explainRejectedPassword, type OpenFgaTarget,
} from './db/ensure-roles.js'

// Session-level advisory lock for the whole run, so concurrent runners during a rolling deploy do not
// race on the same migration. Held on the single connection and released when the process exits.
const MIGRATE_LOCK_KEY = 988_001

// The admin connection only. DATABASE_URL is the restricted runtime role and is never a stand-in for it.
let url: string
await bootErrorTracking('job:migrate') // a failed migration Job is reported, not only its exit code
// error-capture: handled-by config refusal: a missing admin URL, printed before any work, and the Job fails visibly
try { url = requireAdminUrl('the migration runner') } catch (e) { console.error((e as Error).message); process.exit(1) }


// The runner also creates the application's roles, so it needs the runtime URL too. It refuses if
// both URLs name the same role or different servers. `--ensure-roles` runs only that step (useful
// before `pg_restore` on a new cluster).
const ensureRolesOnly = process.argv.includes('--ensure-roles')
let runtimeRole: { user: string; password: string }
let adminUser: string
// OpenFGA's datastore role, from OPENFGA_DATASTORE_URI. Checked before connecting, so a URI naming
// the admin or runtime role is refused up front.
let fgaTarget: OpenFgaTarget
try {
  const urls = checkRoleUrls(process.env)
  runtimeRole = urls.runtime
  adminUser = urls.admin.user
  fgaTarget = checkOpenFgaUrl(process.env, urls.admin, urls.runtime)
} catch (e) { console.error((e as Error).message); process.exit(1) } // error-capture: handled-by config refusal: role URLs rejected before any work
const sql = postgres(url, { max: 1, onnotice: () => {} })

// See migrations-dir.ts for the supported layouts.
const moduleDir = fileURLToPath(new URL('.', import.meta.url))
const choice = chooseMigrationsDir(moduleDir, process.env, existsSync)
if (choice.kind === 'named-missing') {
  // Do not fall back when an explicit directory is missing.
  console.error(`MIGRATIONS_DIR is set to ${choice.named}, and there is no directory there.`)
  console.error('Refusing to fall back: unset it to search the default layouts, or fix the path.')
  process.exit(1)
}
if (choice.kind === 'none') {
  console.error('no migrations directory found. Looked in:\n  ' + choice.candidates.join('\n  '))
  console.error('Set MIGRATIONS_DIR if the SQL lives somewhere else.')
  process.exit(1)
}
const migrationsDir = choice.dir

// Taken before creating the table, and blocking, so a second runner waits instead of failing.
try {
  await explainRejectedPassword('DATABASE_ADMIN_URL', adminUser, () => sql`SELECT pg_advisory_lock(${MIGRATE_LOCK_KEY})`)
} catch (e) {
  if (e instanceof EnsureRolesRefusal) { console.error(e.message); process.exit(1) }
  throw e
}
try {
  // Inside the lock so concurrent runners do not race on CREATE ROLE.
  try {
    const report = await ensureRoles(sql, runtimeRole, (m) => console.log(m))
    console.log(`ensure-roles: ${report.mode} mode as ${report.principal}${report.created.length + report.aligned.length ? '' : ' — nothing to change'}`)
    await assertRoleLogin('DATABASE_URL', runtimeRole.user, () => postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} }))
    if (fgaTarget.kind === 'here') {
      const { fga: fgaRole } = fgaTarget
      const onDb = (database: string) => {
        const u = new URL(url)
        u.pathname = `/${encodeURIComponent(database)}`
        return postgres(u.toString(), { max: 1, onnotice: () => {} })
      }
      const fga = await ensureOpenFgaRole(sql, onDb, fgaRole, (m) => console.log(m))
      await assertRoleLogin('OPENFGA_DATASTORE_URI', fgaRole.user, () =>
        postgres(url, { max: 1, onnotice: () => {}, user: fgaRole.user, password: fgaRole.password, database: fgaRole.database }))
      console.log(`ensure-roles: OpenFGA role ${fga.role} on database ${fga.database}${fga.created.length + fga.aligned.length ? '' : ' — nothing to change'}`)
    } else if (fgaTarget.kind === 'elsewhere') {
      console.log(`ensure-roles: OpenFGA's datastore is on another server (${fgaTarget.fga.host}:${fgaTarget.fga.port}); its role "${fgaTarget.fga.user}" is managed there`)
    } else {
      console.log('ensure-roles: OPENFGA_DATASTORE_URI is not set — OpenFGA\'s role is not checked by this run')
    }
  } catch (e) {
    if (e instanceof EnsureRolesRefusal) { console.error(e.message); await sql.end({ timeout: 1 }); process.exit(1) } // closing the connection releases the lock
    throw e
  }
  if (ensureRolesOnly) {
    await sql`SELECT pg_advisory_unlock(${MIGRATE_LOCK_KEY})`.catch(() => {})
    await sql.end()
    console.log('roles ensured (no schema applied: --ensure-roles)')
    process.exit(0)
  }
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  // Older tables lack the column. Existing rows are backfilled by the loop below.
  await sql`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`

  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort()

  // Raw checksums recorded before checksums ignored comments. Optional, but must parse if present.
  const ledgerPath = join(migrationsDir, 'legacy-checksums.json')
  let ledger: LegacyChecksumLedger = {}
  if (existsSync(ledgerPath)) {
    try { ledger = parseLegacyLedger(await readFile(ledgerPath, 'utf8')) } catch (e) {
      console.error(`${ledgerPath}: ${(e as Error).message}`) // error-capture: handled-by config refusal: a corrupt ledger stops the run before any migration
      process.exit(1)
    }
  }

  for (const file of files) {
    const content = await readFile(join(migrationsDir, file), 'utf8')
    const checksum = migrationChecksum(content)
    const [existing] = await sql<{ checksum: string | null }[]>`SELECT checksum FROM schema_migrations WHERE filename = ${file}`

    if (existing) {
      if (existing.checksum === null) {
        // Row predates the column: record the current checksum once.
        await sql`UPDATE schema_migrations SET checksum = ${checksum} WHERE filename = ${file}`
        console.log(`skip  ${file} (checksum recorded)`)
      } else if (judgeRecordedChecksum(file, existing.checksum, content, ledger).kind === 'mismatch') {
        // An applied migration changed on disk. Re-running is unsafe and skipping would hide it.
        console.error(`CHECKSUM MISMATCH: ${file} was applied with different content than is on disk now.`)
        console.error(`  recorded (applied): ${existing.checksum}`)
        console.error(`  on disk (now):      ${checksum}`)
        console.error('Comments and whitespace may change; the SQL itself may not.')
        if (!existing.checksum.startsWith('v2:') && !existsSync(ledgerPath)) {
          console.error(`The recorded value is a legacy raw checksum and ${ledgerPath} is missing: ship the ledger beside the SQL.`)
        }
        console.error('An already-applied migration must never change.')
        // Reverting can break databases that already applied the changed version.
        console.error('Before restoring the original content, check which version existing databases have applied.')
        console.error('Put the change in a new migration file instead.')
        process.exit(1)
      } else {
        // Keep a matching legacy checksum as is, so a rollback to the previous runner still works.
        console.log(`skip  ${file}`)
      }
      continue
    }

    await sql.begin(async (tx) => {
      await tx.unsafe(content)
      await tx`INSERT INTO schema_migrations (filename, checksum) VALUES (${file}, ${checksum})`
    })
    console.log(`apply ${file}`)
  }
} finally {
  // Release even on error so the next runner is not left waiting.
  await sql`SELECT pg_advisory_unlock(${MIGRATE_LOCK_KEY})`.catch(() => {})
}

await sql.end()
console.log('migrations complete')
