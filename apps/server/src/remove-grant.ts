// A row that names a grant is often the only thing that remembers it. Remove the grant from the store
// first and the row only after, so a failed removal can be tried again.
import { deleteTuples, isAlreadyConverged, writeTuples, type TupleInput } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'

/** One at a time: a batch naming one missing tuple removes none of them. Only "already gone" is ignored. */
export async function removeGrants(fga: OpenFgaClient, grants: Pick<TupleInput, 'user' | 'relation' | 'object'>[]): Promise<void> {
  for (const grant of grants) {
    try {
      await deleteTuples(fga, [grant])
    } catch (err) {
      if (!isAlreadyConverged(err)) throw err
    }
  }
}

/** The same for writing: a batch naming one existing tuple writes none of them. */
export async function addGrants(fga: OpenFgaClient, grants: TupleInput[]): Promise<void> {
  for (const grant of grants) {
    try {
      await writeTuples(fga, [grant])
    } catch (err) {
      if (!isAlreadyConverged(err)) throw err
    }
  }
}

/** Throws, leaving the record, when a grant could not be removed. A grant that is already gone counts as removed. */
export async function removeGrantThenRecord(
  fga: OpenFgaClient,
  grants: Pick<TupleInput, 'user' | 'relation' | 'object'>[],
  removeRecord: () => Promise<unknown>,
): Promise<void> {
  await removeGrants(fga, grants)
  await removeRecord()
}
