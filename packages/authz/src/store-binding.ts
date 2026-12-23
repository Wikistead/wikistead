// Decides which OpenFGA store to bind at boot. A store is created only if this deployment has never
// bound one (recorded in a witness row). Pure: the caller supplies the witness, candidate and liveness.

/** What the witness table says: this deployment has never bound a store, or it named one. */
export type Witness = { storeId: string } | null

/**
 * The store this boot would use: an explicitly configured id or a unique name match. `'none'` means
 * neither. Several stores with the same name are refused before this point.
 */
export type Candidate = { storeId: string } | 'none'

export type StoreBindingOutcome =
  // Witness absent, a store was found (or explicitly named) and it is alive: bind to it and write
  // the witness row for the first time.
  | { kind: 'adopt'; storeId: string }
  // Witness already names this exact store, and it is alive: nothing to write.
  | { kind: 'proceed'; storeId: string }
  // Witness absent, no candidate at all: the caller may create a new store (provided the
  // witness table itself exists, i.e. migrations have run).
  | { kind: 'create' }
  // Every other combination refuses, with a reason specific to the mistake.
  | { kind: 'refuse'; reason: RefusalReason }

export type RefusalReason =
  // No witness, and the configured or found store no longer exists (e.g. a typo in the id).
  | { shape: 'named-candidate-gone'; storeId: string }
  // The witnessed store is the one this boot would use, but it is gone.
  | { shape: 'witness-store-lost'; witnessStoreId: string }
  // This boot would use a different, live store: repointed config or a database restored from elsewhere.
  | { shape: 'witness-mismatch'; witnessStoreId: string; candidateStoreId: string }
  // This boot would use a different store, and neither exists.
  | { shape: 'witness-mismatch-both-gone'; witnessStoreId: string; candidateStoreId: string }

/**
 * @param candidateIsLive Whether `candidate`'s store still exists. `null` iff `candidate === 'none'`
 *   (there is nothing to check).
 * @param witnessStoreIsLive Whether `witness`'s store still exists, checked independently of
 *   `candidateIsLive`. The two ids can differ, and the both-gone refusal needs both facts. `null`
 *   iff `witness === null`.
 */
export function decideStoreBinding(input: {
  witness: Witness
  candidate: Candidate
  candidateIsLive: boolean | null
  witnessStoreIsLive: boolean | null
}): StoreBindingOutcome {
  const { witness, candidate, candidateIsLive, witnessStoreIsLive } = input

  if (witness === null) {
    if (candidate === 'none') return { kind: 'create' }
    if (candidateIsLive) return { kind: 'adopt', storeId: candidate.storeId }
    return { kind: 'refuse', reason: { shape: 'named-candidate-gone', storeId: candidate.storeId } }
  }

  // No store with our name exists, so the witnessed store is gone (store names never change).
  if (candidate === 'none') {
    return { kind: 'refuse', reason: { shape: 'witness-store-lost', witnessStoreId: witness.storeId } }
  }

  if (candidate.storeId === witness.storeId) {
    if (candidateIsLive) return { kind: 'proceed', storeId: witness.storeId }
    return { kind: 'refuse', reason: { shape: 'witness-store-lost', witnessStoreId: witness.storeId } }
  }

  // Mismatch: this boot would use a store the witness does not name.
  if (candidateIsLive) {
    return {
      kind: 'refuse',
      reason: { shape: 'witness-mismatch', witnessStoreId: witness.storeId, candidateStoreId: candidate.storeId },
    }
  }
  if (witnessStoreIsLive === false) {
    return {
      kind: 'refuse',
      reason: {
        shape: 'witness-mismatch-both-gone',
        witnessStoreId: witness.storeId,
        candidateStoreId: candidate.storeId,
      },
    }
  }
  // Candidate gone, witness store live or not checked: still a mismatch.
  return {
    kind: 'refuse',
    reason: { shape: 'witness-mismatch', witnessStoreId: witness.storeId, candidateStoreId: candidate.storeId },
  }
}

/** The message an operator reads. Kept separate from the decision so the two are tested apart. */
export function describeRefusal(reason: RefusalReason): string {
  switch (reason.shape) {
    case 'named-candidate-gone':
      return (
        `store ${reason.storeId} does not exist — a typo or a retired id is not a first install`
      )
    case 'witness-store-lost':
      return (
        `this deployment was bound to store ${reason.witnessStoreId}, which no longer exists — the ` +
        `datastore was lost`
      )
    case 'witness-mismatch':
      return (
        `this deployment is bound to store ${reason.witnessStoreId}, but is pointed at store ` +
        `${reason.candidateStoreId} — a deployment repointed at another store, or a database ` +
        `restored from elsewhere`
      )
    case 'witness-mismatch-both-gone':
      return (
        `this deployment is bound to store ${reason.witnessStoreId} (absent) but pointed at store ` +
        `${reason.candidateStoreId} (also absent) — neither exists`
      )
  }
}
