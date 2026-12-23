import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

// Points the collab suite at the isolated server-test stack, as apps/server does.
// `.env.server-test.local` (store/model ids) is loaded first, and loadEnvFile never
// overrides a variable already set. The tests write tenants and tuples, so any other stack is refused.
export function setup() {
  const root = resolve(import.meta.dirname, '../..')
  for (const f of ['.env.server-test.local', '.env.server-test']) {
    const p = resolve(root, f)
    if (existsSync(p)) (process as any).loadEnvFile(p)
  }
  if (process.env.WIKISTEAD_TEST_STACK !== 'server-test') {
    throw new Error(
      'Refusing to run the collab test suite outside the isolated server-test stack ' +
        '(WIKISTEAD_TEST_STACK != "server-test"). Run `pnpm setup:server-test` first — these tests ' +
        'write tenants, spaces and permission tuples, and must not touch the dev stack.',
    )
  }
}
