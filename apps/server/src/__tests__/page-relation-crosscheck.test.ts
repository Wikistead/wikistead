// The page capability→relation tables in roles.ts (assignment) and pages.ts (grant) must not drift.
// fgaRelationForCap has a default case, so a new relation would otherwise fall through unnoticed.
import { describe, it, expect } from 'vitest'
import { fgaRelationForCap, type PageRelation } from '../routes/pages.js'
import { expansionTuples } from '../routes/roles.js'

const ALL: PageRelation[] = ['view', 'comment', 'edit', 'manage', 'moderate', 'delete', 'share', 'settings', 'publish']

describe('the two page capability→relation tables cannot drift', () => {
  it.each(ALL)('"%s" expands to the same leaf on the grant path and the assignment path', (cap) => {
    const grantLeaf = fgaRelationForCap(cap)
    // The assignment path needs allowSuperset for manage.
    const tuples = expansionTuples('page', 'p1', 'user:u1', cap as never, cap === 'manage')
    expect(tuples).toHaveLength(1)
    expect(tuples[0]!.relation, `both tables agree on ${cap}`).toBe(grantLeaf)
    expect(tuples[0]!.object).toBe('page:p1')
  })

  it('manage without the superset flag is refused, not defaulted', () => {
    // A custom role carrying `manage` must fail at expansion. Falling through would be a bug.
    expect(() => expansionTuples('page', 'p1', 'user:u1', 'manage' as never, false)).toThrow(/not assignable/)
    expect(() => expansionTuples('space', 's1', 'user:u1', 'manage' as never, false)).toThrow(/not assignable/)
  })
})
