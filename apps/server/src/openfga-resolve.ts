// Resolves which OpenFGA store and model this deployment binds to.
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { decideStoreBinding, describeRefusal, dslToModel, modelsMatch, type Witness, type Candidate } from '@wikistead/authz'
// Store-name search lives in @wikistead/authz so the collab server shares it, and is re-exported here.
import { STORE_NAME, listAllStores, searchByName, storeExists } from '@wikistead/authz'
export { STORE_NAME, DUMMY_STORE_ID, listAllStores, searchByName, storeExists } from '@wikistead/authz'
export type { FgaStoreSummary, NameSearch } from '@wikistead/authz'

// The binding (witness) table. Plain `sql`: resolution runs before any tenant exists, so the
// table has no RLS.
export type WitnessRead = { kind: 'row'; witness: Witness } | { kind: 'no-table' }

/** `no-table`: this deployment has not been migrated this far yet. */
export async function readWitness(sql: Sql): Promise<WitnessRead> {
  try {
    const rows = await sql<{ store_id: string }[]>`SELECT store_id FROM openfga_store_binding WHERE id = 'singleton'`
    return { kind: 'row', witness: rows[0] ? { storeId: rows[0].store_id } : null }
  } catch (e) {
    if ((e as { code?: string }).code === '42P01') return { kind: 'no-table' }
    throw e
  }
}

/** Binds this deployment to `storeId` for the first time. Uses a plain INSERT, and rebinding goes through `rebindWitness`. */
export async function writeWitness(sql: Sql, storeId: string): Promise<void> {
  await sql`INSERT INTO openfga_store_binding (store_id) VALUES (${storeId})`
}

/** Used when rotating or resetting a test stack: updates the existing row. */
export async function rebindWitness(sql: Sql, storeId: string): Promise<void> {
  await sql`
    INSERT INTO openfga_store_binding (id, store_id) VALUES ('singleton', ${storeId})
    ON CONFLICT (id) DO UPDATE SET store_id = EXCLUDED.store_id, bound_at = now()
  `
}

/** Deletes the binding row only and never touches a store. */
export async function forgetWitness(sql: Sql): Promise<void> {
  await sql`DELETE FROM openfga_store_binding WHERE id = 'singleton'`
}

export type StoreBindingResult =
  | { kind: 'bound'; storeId: string; created: boolean }
  | { kind: 'refuse'; message: string }
  | { kind: 'wait-for-migration' }

/**
 * Combine the explicit id (or the name search) with the witness via `decideStoreBinding`. A
 * `create` decision is returned to the caller, which creates the store while holding the lock.
 */
export async function resolveStoreBinding(deps: {
  fga: OpenFgaClient
  sql: Sql
  explicitStoreId: string | undefined
}): Promise<
  | StoreBindingResult
  // 'create': the caller must call OpenFGA to create the store, then `writeWitness` with the new id.
  | { kind: 'create' }
> {
  const witnessRead = await readWitness(deps.sql)
  if (witnessRead.kind === 'no-table') return { kind: 'wait-for-migration' }
  const witness = witnessRead.witness

  let candidate: Candidate
  if (deps.explicitStoreId) {
    // An explicit id always wins, with no listing and no creation.
    candidate = { storeId: deps.explicitStoreId }
  } else {
    const stores = await listAllStores(deps.fga)
    const search = searchByName(stores, STORE_NAME)
    if (search.kind === 'ambiguous') {
      return {
        kind: 'refuse',
        message:
          `more than one store is named "${STORE_NAME}": ${search.ids.join(', ')} — pin OPENFGA_STORE_ID ` +
          `explicitly to the right one`,
      }
    }
    candidate = search.kind === 'found' ? { storeId: search.storeId } : 'none'
  }

  const candidateIsLive = candidate === 'none' ? null : await storeExists(deps.fga, candidate.storeId)
  const witnessStoreIsLive =
    witness === null || (candidate !== 'none' && candidate.storeId === witness.storeId)
      ? null // same id as candidate (or no witness at all), so candidateIsLive already answers this
      : await storeExists(deps.fga, witness.storeId)

  const decision = decideStoreBinding({ witness, candidate, candidateIsLive, witnessStoreIsLive })
  switch (decision.kind) {
    case 'create':
      return { kind: 'create' }
    case 'adopt':
      await writeWitness(deps.sql, decision.storeId)
      return { kind: 'bound', storeId: decision.storeId, created: false }
    case 'proceed':
      return { kind: 'bound', storeId: decision.storeId, created: false }
    case 'refuse':
      return { kind: 'refuse', message: describeRefusal(decision.reason) }
  }
}

/**
 * The advisory-lock key every server takes before reading or creating the store binding. The value is
 * fixed (not derived at run time) because servers of different releases must serialize on the same
 * key during a rolling upgrade. It equals the key earlier releases computed with `hashtext`.
 */
export const STORE_BINDING_LOCK_KEY = 1521011063

/**
 * The server and the collab server boot independently against one database, so resolution runs in
 * a transaction holding a Postgres advisory lock (`pg_advisory_xact_lock` waits, and is released
 * at transaction end even on a crash). `bootstrap.ts` takes the same lock.
 *
 * Callers use this entry point: it performs any `create` and writes the witness before releasing
 * the lock, so the next caller finds a bound store.
 */
export async function resolveStoreBindingLocked(
  sql: Sql,
  fga: OpenFgaClient,
  explicitStoreId: string | undefined,
): Promise<StoreBindingResult> {
  return sql.begin(async (tx) => {
    // One fixed key: the table has a single row.
    await tx`SELECT pg_advisory_xact_lock(${STORE_BINDING_LOCK_KEY}::bigint)`
    const locked = tx as unknown as Sql
    const result = await resolveStoreBinding({ fga, sql: locked, explicitStoreId })
    if (result.kind !== 'create') return result
    // A `create` result means the table exists, and the lock excludes concurrent resolution.
    const { id } = await fga.createStore({ name: STORE_NAME })
    await writeWitness(locked, id)
    return { kind: 'bound', storeId: id, created: true }
  })
}

export interface ModelReconcileResult {
  modelId: string
  wrote: boolean
  /**
   * Set when `OPENFGA_MODEL_ID` names a different model from the one adopted. Only reported.
   */
  expectedButNotAdopted: string | null
}

/**
 * Compare the store's newest model with the DSL ({@link modelsMatch}) and adopt it on a match,
 * otherwise write the DSL and adopt the new id. Only the newest model counts: checks against an
 * older model id pay a datastore read each (about a second for a 50-id batch).
 */
export async function reconcileModel(
  fga: OpenFgaClient,
  storeId: string,
  dsl: string,
  expectedModelId: string | undefined,
): Promise<ModelReconcileResult> {
  const wanted = dslToModel(dsl)
  const { authorization_models } = await fga.readAuthorizationModels({ storeId, pageSize: 1 })
  const newest = authorization_models?.[0]

  let modelId: string
  let wrote = false
  if (newest && modelsMatch(newest, wanted)) {
    modelId = newest.id
  } else {
    const { authorization_model_id } = await fga.writeAuthorizationModel(
      wanted as Parameters<OpenFgaClient['writeAuthorizationModel']>[0],
      { storeId },
    )
    modelId = authorization_model_id
    wrote = true
  }

  return {
    modelId,
    wrote,
    expectedButNotAdopted: expectedModelId && expectedModelId !== modelId ? expectedModelId : null,
  }
}
