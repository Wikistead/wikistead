// When the sidebar scrolls the open row into view, and when it does not. The tests drive sequences:
// the row is scrolled to when it arrives, but paging must not move the viewport.
import { describe, it, expect } from 'vitest'
import { alignSelectedRow, decideScroll, mergePaintedWindow, mergeReachedWindow, visibleBranchPages, NO_SCROLL_YET, type ScrollMemory } from './scroll-to-selection'

/** Drive a sequence and return which steps scrolled. */
const run = (steps: readonly { id: string | null; here: boolean }[]): boolean[] => {
  let memory: ScrollMemory = NO_SCROLL_YET
  const scrolled: boolean[] = []
  for (const s of steps) {
    const d = decideScroll(memory, s.id, s.here)
    memory = d.next
    scrolled.push(d.scroll)
  }
  return scrolled
}

describe('the sidebar scrolls to the open row', () => {
  it('scrolls when a selection arrives', () => {
    expect(run([{ id: 'p1', here: true }])).toEqual([true])
  })

  it('waits for a row that is not in the tree yet, then scrolls when it arrives', () => {
    // A just-created page: navigation happens before the refetch draws its row.
    expect(run([{ id: 'p1', here: false }, { id: 'p1', here: true }])).toEqual([false, true])
  })

  it('paging does not pull a scrolling user back', () => {
    // `more:` appends a new array, but the row never left.
    expect(run([
      { id: 'p1', here: true },
      { id: 'p1', here: true },
      { id: 'p1', here: true },
    ])).toEqual([true, false, false])
  })

  it('re-aligns when a window inserted before the selected row moves it', () => {
    let memory: ScrollMemory = NO_SCROLL_YET
    const first = decideScroll(memory, 'p1', true, '31')
    memory = first.next
    const insertedBefore = decideScroll(memory, 'p1', true, '61')
    expect([first.scroll, insertedBefore.scroll]).toEqual([true, true])
  })

  it('appending after the selected row keeps its structural position stable', () => {
    let memory: ScrollMemory = NO_SCROLL_YET
    const first = decideScroll(memory, 'p1', true, '5')
    memory = first.next
    const appendedAfter = decideScroll(memory, 'p1', true, '5')
    expect([first.scroll, appendedAfter.scroll]).toEqual([true, false])
  })

  it('leaves the viewport alone when the user scrolled before a window insertion', () => {
    const aligned = decideScroll(NO_SCROLL_YET, 'p1', true, '31').next
    const moved = decideScroll(aligned, 'p1', true, '61', false)
    expect(moved.scroll).toBe(false)
    expect(moved.next.rowPosition).toBe('61')
  })

  it('still aligns after an inserted window if the user has not scrolled', () => {
    const aligned = decideScroll(NO_SCROLL_YET, 'p1', true, '31').next
    expect(decideScroll(aligned, 'p1', true, '61', true).scroll).toBe(true)
  })

  it('a row that disappears and returns is scrolled to again', () => {
    // The user scrolled down and opened a row. The repaint drops it with the first window, and the
    // reach brings it back elsewhere, so it must be scrolled to again.
    expect(run([
      { id: 'p1', here: true },   // clicked, with its row in the loaded window
      { id: 'p1', here: false },  // paint reseeds the branch: row gone
      { id: 'p1', here: true },   // reach replaces the window: row back, elsewhere
    ])).toEqual([true, false, true])
  })

  it('…and it does not scroll again once it has settled', () => {
    // After the row returns and is scrolled to, further tree changes leave the viewport alone.
    expect(run([
      { id: 'p1', here: true },
      { id: 'p1', here: false },
      { id: 'p1', here: true },
      { id: 'p1', here: true },
      { id: 'p1', here: true },
    ])).toEqual([true, false, true, false, false])
  })

  it('a new selection scrolls even if the previous one never left', () => {
    expect(run([{ id: 'p1', here: true }, { id: 'p2', here: true }])).toEqual([true, true])
  })

  it('losing the selection forgets everything, so returning to the same page scrolls', () => {
    // Navigating away and back is two events.
    expect(run([
      { id: 'p1', here: true },
      { id: null, here: false },
      { id: 'p1', here: true },
    ])).toEqual([true, false, true])
  })
})

describe('a row already on screen is never scrolled', () => {
  it('clicking a visible row does not call scroll at all', async () => {
    let scrolls = 0
    const aligned = await alignSelectedRow({
      scroll: () => { scrolls += 1 },
      afterLayout: async () => {},
      isVisible: () => true,
    })
    expect(aligned).toBe(true)
    expect(scrolls).toBe(0)
  })

  it('an off-screen row still scrolls once', async () => {
    let scrolls = 0
    const aligned = await alignSelectedRow({
      scroll: () => { scrolls += 1 },
      afterLayout: async () => {},
      isVisible: () => scrolls >= 1,
    })
    expect(aligned).toBe(true)
    expect(scrolls).toBe(1)
  })
})

describe('alignment finishes only when the selected row is visible', () => {
  it('retries after a tree rebuild ignores the first scroll request', async () => {
    let scrolls = 0
    let layouts = 0
    const aligned = await alignSelectedRow({
      scroll: () => { scrolls += 1 },
      afterLayout: async () => { layouts += 1 },
      isVisible: () => layouts >= 2,
    })
    expect(aligned).toBe(true)
    expect(scrolls).toBe(2)
  })

  it('stops at the bound when no rendered row can confirm the request', async () => {
    let scrolls = 0
    const aligned = await alignSelectedRow({
      scroll: () => { scrolls += 1 },
      afterLayout: async () => {},
      isVisible: () => false,
    }, 3)
    expect(aligned).toBe(false)
    expect(scrolls).toBe(3)
  })
})

describe('a repaint keeps rows loaded past the first window', () => {
  const w = (ids: string[], cursor: string | null = null) => ({ pages: ids.map((id) => ({ id })), nextCursor: cursor })

  it('keeps the tail, and takes the cursor that points past it', () => {
    // Three windows loaded, and the paint returns the first. The rows past it must stay.
    const existing = w(['a', 'b', 'c', 'd', 'e', 'f'], 'cur-after-f')
    const fresh = w(['a', 'b', 'c'], 'cur-after-c')
    const out = mergePaintedWindow(existing, fresh)
    expect(out.pages.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(out.nextCursor, 'the fresh cursor would re-fetch rows already on screen').toBe('cur-after-f')
  })

  it('the fresh window is authoritative for what it covers', () => {
    // Edits inside the first window apply: the tail is kept, the head is replaced. Both sides carry
    // a cursor. The no-cursor case is below.
    const out = mergePaintedWindow(w(['a', 'b', 'c', 'd'], 'cur-d'), w(['a', 'x', 'c'], 'cur-c'))
    expect(out.pages.map((p) => p.id)).toEqual(['a', 'x', 'c', 'd'])
  })

  it('takes the fresh answer whole when the tail cannot be positioned', () => {
    // The fresh window's last row is not in the held copy, so it cannot be spliced.
    const out = mergePaintedWindow(w(['a', 'b', 'c', 'd'], 'cur-d'), w(['x', 'y', 'z'], 'cur-z'))
    expect(out.pages.map((p) => p.id)).toEqual(['x', 'y', 'z'])
  })

  it('takes the fresh answer when nothing more was loaded', () => {
    expect(mergePaintedWindow(undefined, w(['a', 'b'])).pages.map((p) => p.id)).toEqual(['a', 'b'])
    expect(mergePaintedWindow(w(['a', 'b']), w(['a', 'b'])).pages.map((p) => p.id)).toEqual(['a', 'b'])
  })

  it('a fresh window with no cursor covers the whole branch, so no tail is kept', () => {
    // No cursor means the fresh answer covers the whole branch, and keeping a tail would bring deleted
    // rows back.
    const out = mergePaintedWindow(w(['a', 'b', 'c', 'd', 'e'], 'cur'), w(['a', 'b'], null))
    expect(out.pages.map((p) => p.id), 'a deleted row came back through the join').toEqual(['a', 'b'])
  })

  it('a shortened window that has a cursor still keeps its tail', () => {

    // The branch has more rows, so the tail is still the user's.
    const out = mergePaintedWindow(w(['a', 'b', 'c', 'd', 'e'], 'cur-e'), w(['a', 'b'], 'cur-b'))
    expect(out.pages.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})

describe('reload keeps the first and reached windows distinct', () => {
  const w = (ids: string[], cursor: string | null = null) => ({ pages: ids.map((id) => ({ id })), nextCursor: cursor })

  it('keeps the first window and its paging cursor when reach finds a distant target', () => {
    const painted = mergePaintedWindow(undefined, w(['a', 'b', 'c'], 'after-c'))
    const reached = mergeReachedWindow(painted, w(['x', 'selected', 'z'], 'after-z'))

    expect(visibleBranchPages(reached).map((page) => page.id)).toEqual(['a', 'b', 'c', 'x', 'selected', 'z'])
    expect(reached.nextCursor, 'paging must still fill the gap after the first window').toBe('after-c')
    expect(reached.reachedWindow?.nextCursor).toBe('after-z')
  })

  it('de-duplicates a reached window as ordinary paging catches up to it', () => {
    const reached = mergeReachedWindow(w(['a', 'b', 'c', 'x'], 'after-x'), w(['x', 'selected', 'z'], 'after-z'))
    expect(visibleBranchPages(reached).map((page) => page.id)).toEqual(['a', 'b', 'c', 'x', 'selected', 'z'])
  })

  it('keeps the reached window when the first window repaints', () => {
    const reached = mergeReachedWindow(w(['a', 'b', 'c'], 'after-c'), w(['x', 'selected', 'z'], 'after-z'))
    const repainted = mergePaintedWindow(reached, w(['a', 'b', 'c'], 'after-c'))
    expect(visibleBranchPages(repainted).map((page) => page.id)).toEqual(['a', 'b', 'c', 'x', 'selected', 'z'])
  })

  it('does not add a reached window when the selected page is already held', () => {
    const first = w(['a', 'selected', 'c'], 'after-c')
    expect(mergeReachedWindow(first, w(['selected'], 'after-selected'))).toBe(first)
  })
})
