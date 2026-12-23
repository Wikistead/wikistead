import { defineConfig } from 'vitest/config'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

// Integration tests run against the isolated test stack (docker-compose.server-test.yml,
// `pnpm setup:server-test`): some of them wipe spaces and mutate members.
//
// process.loadEnvFile does not override an already-set variable, so .env.server-test.local
// (the bootstrapped FGA store/model ids) is loaded first, then .env.server-test.
//
// Safety valve: the suite is destructive, so it runs only against the isolated server-test stack.
// .env.server-test sets WIKISTEAD_TEST_STACK; if it is not 'server-test' after loading (file
// deleted, never set up, or DATABASE_URL repointed at dev), the run stops with a setup hint.
function loadEnv() {
  const root = resolve(import.meta.dirname, '../..')
  for (const f of ['.env.server-test.local', '.env.server-test']) {
    const p = resolve(root, f)
    if (existsSync(p)) (process as any).loadEnvFile(p)
  }
  if (process.env.WIKISTEAD_TEST_STACK !== 'server-test') {
    throw new Error(
      'Refusing to run the server test suite outside the isolated server-test stack ' +
        '(WIKISTEAD_TEST_STACK != "server-test"). Run `pnpm setup:server-test` first: the suite is ' +
        'destructive and must not touch the dev DB.',
    )
  }
}
loadEnv()

export default defineConfig({
  test: {
    // Integration tests share a single DB instance, so files run sequentially.
    fileParallelism: false,
    // One run at a time per stack: two runs on a shared stack interleave on the same tenant rows.
    globalSetup: ['./src/__tests__/helpers/global-stack-lock.ts'],
    // Security-notice rows that earlier files queued as a side effect of their fixtures are cleared
    // before each file, so a drain cannot deliver them into the next file's fake driver.
    setupFiles: ['./src/__tests__/helpers/setup-security-notice-reset.ts'],
  },
})
