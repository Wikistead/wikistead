// Heals FGA store and model drift on the isolated test stacks. The stack's OPENFGA_STORE_ID /
// OPENFGA_MODEL_ID are recorded in a local env file, so the recorded store can be gone (volume
// recreated) or the model outdated (model.fga changed since setup). Runs at the start of each suite.
// Refuses to run outside the expected test stack.
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OpenFgaClient } from '@openfga/sdk'
// Shared with apps/server/src/openfga-guard.ts. Resolves to packages/authz's built dist, so it must
// be built first.
import { canonicalModel, dslToModel } from '@wikistead/authz'

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// The store name bootstrap.ts creates (one FGA instance per stack).
const STORE_NAME = 'wikistead'
// Any valid ULID works for store-listing calls (the client just validates the format).
const DUMMY_STORE = '01H5M3YCPQ3ZHWT1J8RYATM4WN'

export interface EnsureStackOpts {
  label: string // log prefix, e.g. 'ensure-test-model'
  stack: string // required WIKISTEAD_TEST_STACK value
  envFiles: string[] // repo-root-relative, local first (loadEnvFile never overrides a set var)
  localEnvFile: string // the local env override this heal may rewrite
  setupCmd: string // full re-setup command for the unhealable case (no live store = no seeds)
}

function upsertEnvVar(env: string, key: string, value: string): string {
  const line = `${key}=${value}`
  if (new RegExp(`^${key}=.*$`, 'm').test(env)) return env.replace(new RegExp(`^${key}=.*$`, 'm'), line)
  return `${env}${env.endsWith('\n') || env === '' ? '' : '\n'}${line}\n`
}

export async function ensureStackModel(opts: EnsureStackOpts): Promise<void> {
  const log = (msg: string) => console.error(`${opts.label}: ${msg}`)

  for (const f of opts.envFiles) {
    const p = join(repoRoot, f)
    if (existsSync(p)) (process as unknown as { loadEnvFile(p: string): void }).loadEnvFile(p)
  }

  if (process.env.WIKISTEAD_TEST_STACK !== opts.stack) {
    log(
      `refusing to run outside the isolated ${opts.stack} stack ` +
        `(WIKISTEAD_TEST_STACK != "${opts.stack}"). Run \`${opts.setupCmd}\` first.`,
    )
    process.exit(1)
  }

  const apiUrl = process.env.OPENFGA_API_URL ?? 'http://localhost:8080'
  const pinnedStoreId = process.env.OPENFGA_STORE_ID
  const pinnedModelId = process.env.OPENFGA_MODEL_ID
  const localEnvPath = join(repoRoot, opts.localEnvFile)

  // Store drift first: find the live store by name.
  const fgaAnon = new OpenFgaClient({ apiUrl, storeId: DUMMY_STORE })
  let liveStoreId: string | undefined
  try {
    const { stores } = await (fgaAnon as unknown as { api: { listStores(): Promise<{ stores?: { id: string; name: string }[] }> } }).api.listStores()
    liveStoreId = stores?.find((s) => s.name === STORE_NAME)?.id
  } catch (e) {
    log(`cannot reach OpenFGA at ${apiUrl} (stack down?). Run \`${opts.setupCmd}\`. (${e})`)
    process.exit(1)
  }
  if (!liveStoreId) {
    // A new store would have no seed tuples, so only a full setup can recover.
    log(`no "${STORE_NAME}" store exists on ${apiUrl} — run \`${opts.setupCmd}\` (seeds required).`)
    process.exit(1)
  }

  let storeId = pinnedStoreId
  let repointedStore = false
  if (storeId !== liveStoreId) {
    log(
      pinnedStoreId
        ? `pinned store ${pinnedStoreId} no longer exists (stack recreated); re-pointing at live store ${liveStoreId}`
        : `no OPENFGA_STORE_ID pinned — pointing at live store ${liveStoreId}`,
    )
    storeId = liveStoreId
    repointedStore = true
  }

  const dsl = await readFile(join(repoRoot, 'infra/openfga/model.fga'), 'utf8')
  const wanted = dslToModel(dsl)
  const fga = new OpenFgaClient({ apiUrl, storeId })

  // Select the store's newest model when it matches. OpenFGA caches only the latest model and reads
  // older ones from the datastore on every check (~20 ms each), which makes large batch checks time out.
  let modelId = pinnedModelId
  let wroteModel = false
  let matches = false
  if (!repointedStore) {
    try {
      const { authorization_models } = await fga.readAuthorizationModels({ pageSize: 1 })
      const newest = authorization_models?.[0]
      const newestMatches =
        !!newest && JSON.stringify(canonicalModel(newest)) === JSON.stringify(canonicalModel(wanted))
      if (newestMatches && newest.id === modelId) {
        matches = true
        log(`pinned model ${modelId} matches model.fga and is the store's newest — ok`)
      } else if (newestMatches) {
        matches = true
        log(
          `pinned model ${modelId ?? '(none)'} is behind the store's newest ${newest.id}, which is the ` +
          'same model — re-pinning (a non-newest pin makes every check a datastore read)',
        )
        modelId = newest.id
      } else {
        log(
          modelId
            ? `pinned model ${modelId} is outdated (model.fga changed); rewriting`
            : 'no OPENFGA_MODEL_ID pinned — writing the current model',
        )
      }
    } catch {
      log(`could not read this store's models — rewriting`)
    }
  }

  if (!matches) {
    const { authorization_model_id } = await fga.writeAuthorizationModel(wanted as never)
    modelId = authorization_model_id
    wroteModel = true
    log(`wrote model ${modelId}`)
  }

  if (repointedStore || wroteModel || modelId !== pinnedModelId) {
    // Only the local env file is updated, never the committed ones.
    let env = existsSync(localEnvPath) ? await readFile(localEnvPath, 'utf8') : ''
    env = upsertEnvVar(env, 'OPENFGA_STORE_ID', storeId!)
    env = upsertEnvVar(env, 'OPENFGA_MODEL_ID', modelId!)
    await writeFile(localEnvPath, env)
    log(`updated ${localEnvPath}`)
  }
}
