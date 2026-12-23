// Finding the OpenFGA store by name. Shared by the API server's boot resolution (the only path that
// may create a store or write a model) and read-only processes such as collab.
import { OpenFgaClient, FgaApiNotFoundError } from '@openfga/sdk'
import { supplyResolvedFga } from './client.js'

/** Every store name this product's tooling creates (`infra/openfga/bootstrap.ts` and its kin). */
export const STORE_NAME = 'wikistead'
// Any valid ULID works for calls made before the real store id is known, such as listing stores.
export const DUMMY_STORE_ID = '01H5M3YCPQ3ZHWT1J8RYATM4WN'

export interface FgaStoreSummary {
  id: string
  name: string
}

/**
 * Lists all stores, following continuation tokens. Missing a store on a later page would lead boot
 * to create a duplicate.
 */
export async function listAllStores(fga: OpenFgaClient): Promise<FgaStoreSummary[]> {
  const out: FgaStoreSummary[] = []
  let continuationToken: string | undefined
  do {
    const { stores, continuation_token } = await fga.listStores({ continuationToken, pageSize: 100 })
    for (const s of stores ?? []) out.push({ id: s.id, name: s.name })
    continuationToken = continuation_token || undefined
  } while (continuationToken)
  return out
}

export type NameSearch =
  | { kind: 'found'; storeId: string }
  | { kind: 'none' }
  // Several stores share the name. The caller refuses and lists the ids without picking one.
  | { kind: 'ambiguous'; ids: string[] }

/** Pure: the name-lookup ambiguity rule, over an already-drained list. */
export function searchByName(stores: readonly FgaStoreSummary[], name: string): NameSearch {
  const ids = stores.filter((s) => s.name === name).map((s) => s.id)
  if (ids.length === 0) return { kind: 'none' }
  if (ids.length === 1) return { kind: 'found', storeId: ids[0]! }
  return { kind: 'ambiguous', ids }
}

/** Whether a specific store id still answers. A 404 is "gone", and anything else is a real failure. */
export async function storeExists(fga: OpenFgaClient, storeId: string): Promise<boolean> {
  try {
    await fga.getStore({ storeId })
    return true
  } catch (e) {
    if (e instanceof FgaApiNotFoundError) return false
    throw e
  }
}

export interface ReadOnlyFgaResolution {
  storeId: string
  storeState: 'given' | 'found'
  modelId: string
  modelState: 'given' | 'found'
}

/**
 * Binds `fgaClient` in processes other than the API server. Finds the store and model or throws.
 * It never creates a store, writes a model or touches the witness row.
 *
 * - `OPENFGA_STORE_ID` is used as given. Otherwise the single store named {@link STORE_NAME}.
 * - `OPENFGA_MODEL_ID` is used as given. Otherwise the store's newest model. A store with no model
 *   is refused, since only the API server may write one.
 *
 * `makeClient` lets tests supply a fake client.
 */
export async function resolveFgaReadOnly(
  env: NodeJS.ProcessEnv,
  deps: {
    fga?: OpenFgaClient
    makeClient?: (storeId: string, modelId: string) => OpenFgaClient
    log?: (line: string) => void
    who?: string
  } = {},
): Promise<ReadOnlyFgaResolution> {
  const apiUrl = env.OPENFGA_API_URL ?? 'http://localhost:8080'
  const who = deps.who ?? 'this process'
  const lister = deps.fga ?? new OpenFgaClient({ apiUrl, storeId: DUMMY_STORE_ID })
  const refuse = (what: string): never => {
    throw new Error(
      `FATAL: ${who} could not resolve its OpenFGA store: ${what}. It only reads — the ` +
        `API server's boot is what creates the store and writes the model — so start the API server ` +
        `first, or pin OPENFGA_STORE_ID / OPENFGA_MODEL_ID.`,
    )
  }

  let storeId = env.OPENFGA_STORE_ID || undefined
  const storeState: ReadOnlyFgaResolution['storeState'] = storeId ? 'given' : 'found'
  if (!storeId) {
    const search = searchByName(await listAllStores(lister), STORE_NAME)
    if (search.kind === 'none') refuse(`no store is named "${STORE_NAME}" at ${apiUrl}`)
    if (search.kind === 'ambiguous') {
      refuse(`more than one store is named "${STORE_NAME}": ${search.ids.join(', ')} — pin OPENFGA_STORE_ID`)
    }
    storeId = (search as { storeId: string }).storeId
  }

  let modelId = env.OPENFGA_MODEL_ID || undefined
  const modelState: ReadOnlyFgaResolution['modelState'] = modelId ? 'given' : 'found'
  if (!modelId) {
    const { authorization_models } = await lister.readAuthorizationModels({ storeId, pageSize: 1 })
    modelId = authorization_models?.[0]?.id
    if (!modelId) refuse(`store ${storeId} has no authorization model yet`)
  }

  const client = deps.makeClient
    ? deps.makeClient(storeId, modelId!)
    : new OpenFgaClient({ apiUrl, storeId, authorizationModelId: modelId })
  supplyResolvedFga(client, modelId)
  ;(deps.log ?? ((line: string) => console.log(line)))(
    `openfga-resolve: store=${storeId} (${storeState}), model=${modelId} (${modelState}) — read-only`,
  )
  return { storeId, storeState, modelId: modelId!, modelState }
}
