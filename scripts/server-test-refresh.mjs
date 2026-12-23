// Rotates the server-test permission store when it has grown too large, or says why it did nothing.
//
// Tuples accumulate across runs and a large store slows authorization checks enough to time out
// (`deadline_exceeded`) in whichever suite batches them. This is a no-op unless the tree has a
// bootstrapped isolated stack, the stack is up, and its store is over the threshold.
//
// It runs once from `pnpm test`. Running it per package would be unsafe: the packages share one stack, and rotating the store
// under a running suite causes `authorization_model_not_found`.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serverTestPorts, serverTestComposeEnv } from './test-stack-ports.mjs'
import { countTuples, rotateStore, refreshVerdict, REFRESH_THRESHOLD, seedTuples, seedPresence, unseededMessage } from './server-test-store.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL = join(repo, '.env.server-test.local')

async function main() {
  const hasLocalEnv = existsSync(LOCAL)
  if (hasLocalEnv) {
    // Local file first because it carries the values setup wrote. `loadEnvFile` never overrides a set variable.
    for (const f of ['.env.server-test.local', '.env.server-test']) {
      const p = join(repo, f)
      if (existsSync(p)) process.loadEnvFile(p)
    }
  }
  const marker = process.env.WIKISTEAD_TEST_STACK
  const ports = serverTestPorts()
  // Real environment variables override any `--env-file` the child steps pass.
  const env = {
    ...process.env,
    ...serverTestComposeEnv(ports),
    DATABASE_URL: `postgres://app:app@localhost:${ports.pg}/app`,
    DATABASE_ADMIN_URL: `postgres://postgres:postgres@localhost:${ports.pg}/app`,
    VALKEY_URL: `redis://localhost:${ports.valkey}`,
    OPENFGA_API_URL: `http://localhost:${ports.fgaHttp}`,
    MEILI_HOST: `http://localhost:${ports.meili}`,
    S3_ENDPOINT: `http://localhost:${ports.s3}`,
    SMTP_PORT: String(ports.smtp),
    MAILPIT_API_URL: `http://localhost:${ports.mailpit}/api/v1`,
  }
  // The store this run uses must hold the seed, whether or not it was just rotated: an empty store
  // shows up mid-suite as 401s.
  const confirmSeeded = async (currentEnv) => {
    const presence = await seedPresence({ env: currentEnv, tuples: seedTuples(repo) })
    if (presence.verdict === 'missing') {
      console.error(unseededMessage(presence.missing))
      process.exitCode = 1
      return false
    }
    if (presence.verdict === 'unknown') console.log(`[store-refresh] could not confirm the seed — ${presence.why}`)
    return true
  }

  // Counting spawns a child, so do the cheap checks first.
  const tuples = hasLocalEnv && marker === 'server-test' ? countTuples({ repo, env }) : null
  switch (refreshVerdict({ hasLocalEnv, marker, tuples })) {
    case 'no-stack':
      return console.log('[store-refresh] no .env.server-test.local — no isolated stack in this tree, nothing to refresh')
    case 'not-mine':
      return console.log('[store-refresh] the stack marker is not "server-test" — refusing to touch anything')
    case 'unknown':
      // Stack down or OpenFGA schema changed. This is best effort, and the test run will report its own error.
      return console.log('[store-refresh] could not read the permission store — leaving it alone')
    case 'keep':
      console.log(`[store-refresh] ${tuples} tuple(s), under the ${REFRESH_THRESHOLD} threshold — keeping this store`)
      return void (await confirmSeeded(env))
    default: {
      console.log(`[store-refresh] ${tuples} tuple(s), over the ${REFRESH_THRESHOLD} threshold — rotating (project ${ports.project})`)
      const { storeId, modelId } = rotateStore({ repo, ports, env, localEnvPath: LOCAL })
      // Use the ids the rotation just created. The ones loaded at startup are retired.
      return void (await confirmSeeded({ ...env, OPENFGA_STORE_ID: storeId, OPENFGA_MODEL_ID: modelId }))
    }
  }
}

await main()
