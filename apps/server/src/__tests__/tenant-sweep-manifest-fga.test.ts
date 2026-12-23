// collectResetFgaObjectIds and resourceIdSetsForPolymorphicSweep. Pure unit tests.
import { describe, it, expect } from 'vitest'
import { collectResetFgaObjectIds, resourceIdSetsForPolymorphicSweep, reconstructDoomedIds, UnrecognisedFgaObjectError } from '../tenant-sweep/manifest-fga.js'
import type { DoomedIds } from '../tenant-sweep/manifest-keys.js'

const doomed: DoomedIds = { spaceIds: ['space:doomed'], pageIds: ['page:kept', 'page:doomed'] }

describe('collectResetFgaObjectIds', () => {
  it('formats every doomed space and every page (kept or not) as FGA object strings', () => {
    expect(collectResetFgaObjectIds(doomed).sort()).toEqual([
      'page:page:doomed',
      'page:page:kept',
      'space:space:doomed',
    ].sort())
  })

  it('never emits tenant:, template: or group: objects', () => {
    const ids = collectResetFgaObjectIds(doomed)
    for (const id of ids) expect(id).toMatch(/^(space|page):/)
  })

  // The kept page appears only because doomed.pageIds includes it.
  it('produces a different list when pageIds omits the kept page', () => {
    const withoutKept = collectResetFgaObjectIds({ spaceIds: doomed.spaceIds, pageIds: ['page:doomed'] })
    expect(withoutKept).not.toContain('page:page:kept')
    expect(withoutKept.length).toBeLessThan(collectResetFgaObjectIds(doomed).length)
  })
})

describe('resourceIdSetsForPolymorphicSweep', () => {
  it('maps space resources to doomed spaces only and page resources to every page', () => {
    const sets = resourceIdSetsForPolymorphicSweep(doomed)
    expect(sets.space).toEqual(doomed.spaceIds)
    expect(sets.page).toEqual(doomed.pageIds)
    // the kept space's id must not appear on the space side, or its share links would be swept
    expect(sets.space).not.toContain('space:kept')
  })
})

// The inverse of `collectResetFgaObjectIds`, used to rebuild `DoomedIds` when resuming a sweep.
describe('reconstructDoomedIds', () => {
  it('round-trips ids that contain "space:" or "page:", stripping only the outer prefix', () => {
    const objectIds = collectResetFgaObjectIds(doomed)
    expect(reconstructDoomedIds(objectIds)).toEqual(doomed)
  })

  it('round-trips a simple, unambiguous fixture exactly', () => {
    const simple: DoomedIds = { spaceIds: ['s1', 's2'], pageIds: ['p1'] }
    const objectIds = collectResetFgaObjectIds(simple)
    expect(reconstructDoomedIds(objectIds)).toEqual(simple)
  })

  // An entry without a `space:` or `page:` prefix is an error, like unknown entries elsewhere in this
  // directory (`UnclassifiableSchemaError`, the derive functions' `unknown`).
  it('throws on an unrecognised object prefix', () => {
    expect(() => reconstructDoomedIds(['space:s1', 'template:t1', 'page:p1']))
      .toThrow(UnrecognisedFgaObjectError)
    try {
      reconstructDoomedIds(['space:s1', 'template:t1', 'page:p1'])
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(UnrecognisedFgaObjectError)
      expect((e as UnrecognisedFgaObjectError).objects).toEqual(['template:t1'])
    }
  })
})
