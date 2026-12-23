// The FGA object ids a reset manifest records before anything is destroyed, so the executor can call
// `deleteObjectTuples` per object later without re-deriving them from rows that are gone. Deleting an
// object's tuples also removes its parent-link tuples (e.g. `space:S` as `space` of `page:P`).
//
// Collected: `space:<id>` for doomed spaces, `page:<id>` for every page. Templates (self-contained
// snapshots), groups (untouched by a reset) and the tenant (survives a reset) are not collected.
// Pure: formats the same `DoomedIds` that `collectResetStorageKeys` uses.
import type { DoomedIds } from './manifest-keys.js'

export function collectResetFgaObjectIds(doomed: DoomedIds): string[] {
  return [
    ...doomed.spaceIds.map((id) => `space:${id}`),
    ...doomed.pageIds.map((id) => `page:${id}`),
  ]
}

// The id set to match for each resource_type in the polymorphic tables: space rows against doomed spaces
// only (a kept space keeps its share links), page rows against every page.
export function resourceIdSetsForPolymorphicSweep(doomed: DoomedIds): { space: readonly string[]; page: readonly string[] } {
  return { space: doomed.spaceIds, page: doomed.pageIds }
}

// The inverse of `collectResetFgaObjectIds`, so a resumed sweep uses the recorded scope instead of
// recomputing it from partly deleted rows. An unrecognised prefix refuses the resume.
export class UnrecognisedFgaObjectError extends Error {
  constructor(public readonly objects: readonly string[]) {
    super(`reconstructDoomedIds: ${objects.length} fga_object_ids entr(y/ies) match neither 'space:' nor 'page:' — ${objects.join(', ')}`)
    this.name = 'UnrecognisedFgaObjectError'
  }
}

export function reconstructDoomedIds(fgaObjectIds: readonly string[]): DoomedIds {
  const spaceIds: string[] = []
  const pageIds: string[] = []
  const unrecognised: string[] = []
  for (const object of fgaObjectIds) {
    if (object.startsWith('space:')) spaceIds.push(object.slice('space:'.length))
    else if (object.startsWith('page:')) pageIds.push(object.slice('page:'.length))
    else unrecognised.push(object)
  }
  if (unrecognised.length > 0) throw new UnrecognisedFgaObjectError(unrecognised)
  return { spaceIds, pageIds }
}
