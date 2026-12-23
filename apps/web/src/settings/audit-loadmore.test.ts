// auditListState ends the audit list when the last fetched page is shorter than the limit (including
// an empty page). The row count alone cannot tell.
import { describe, it, expect } from 'vitest'
import { auditListState, AUDIT_PAGE_LIMIT } from './AdminAuditTab'

const page = (n: number, offset = 0) => Array.from({ length: n }, (_, i) => ({ seq: offset + i }))

describe('auditListState end state', () => {
  it('ends the list on the empty follow-up page when the total is an exact multiple', () => {
    // 100 rows total: two full pages, then the next click returns [].
    const full1 = page(AUDIT_PAGE_LIMIT, 0)
    const full2 = page(AUDIT_PAGE_LIMIT, 50)
    const beforeClick = auditListState(full1, [full1, full2])
    expect(beforeClick.canLoadMore).toBe(true) // two full pages: the end is not yet known
    expect(beforeClick.showEndNotice).toBe(false)

    const afterEmpty = auditListState(full1, [full1, full2, []])
    expect(afterEmpty.rows.length).toBe(100) // the empty page adds nothing…
    expect(afterEmpty.canLoadMore).toBe(false) // …and the button goes away (old heuristic: 100 % 50 === 0 kept it)
    expect(afterEmpty.showEndNotice).toBe(true) // …with an explicit "that's all" signal
  })

  it('ends the list and shows the end marker on a partial last page', () => {
    const full = page(AUDIT_PAGE_LIMIT, 0)
    const short = page(20, 50)
    const s = auditListState(full, [full, short])
    expect(s.rows.length).toBe(70)
    expect(s.canLoadMore).toBe(false)
    expect(s.showEndNotice).toBe(true) // old behaviour: button silently gone, no end marker
  })

  it('a log that fits its first page shows neither the button nor the end marker', () => {
    const s = auditListState(page(30), [])
    expect(s.canLoadMore).toBe(false)
    expect(s.showEndNotice).toBe(false)
  })

  it('a full first page offers load-more without an end marker', () => {
    const s = auditListState(page(AUDIT_PAGE_LIMIT), [])
    expect(s.canLoadMore).toBe(true)
    expect(s.showEndNotice).toBe(false)
  })

  it('empty and unloaded logs are inert', () => {
    expect(auditListState([], [])).toMatchObject({ rows: [], canLoadMore: false, showEndNotice: false })
    expect(auditListState(undefined, [])).toMatchObject({ rows: [], canLoadMore: false, showEndNotice: false })
  })
})
