import { describe, it, expect } from "vitest"
import { EditorState } from "@codemirror/state"
import { markdownExtension } from "../markdown-config"
import { blockRangeAt, computeBlockMove } from "./block-move"

const mk = (doc: string) => EditorState.create({ doc, extensions: [markdownExtension()] })
// Move the block containing `pos` to before the block starting at line `targetLine`
// (or to end when targetLine is null). Returns the resulting doc.
function move(doc: string, pos: number, targetLine: number | null): string {
  const state = mk(doc)
  const src = blockRangeAt(state, pos)!
  const target = targetLine == null ? state.doc.length : state.doc.line(targetLine).from
  const res = computeBlockMove(state.doc, src, target)
  return res ? state.update({ changes: res.changes }).state.doc.toString() : doc
}
const nlCount = (s: string) => (s.match(/\n/g) ?? []).length

describe("blockRangeAt", () => {
  it("spans a whole pipe table atom (fence never split)", () => {
    const doc = "intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nout"
    const s = mk(doc)
    const r = blockRangeAt(s, s.doc.line(4).from)!
    expect(s.doc.sliceString(r.from, r.to)).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |")
  })
  it("returns null on a blank line", () => {
    const s = mk("a\n\nb")
    expect(blockRangeAt(s, s.doc.line(2).from)).toBeNull()
  })
})

// A block owns its trailing separator. Three blocks: "A\n\nB\n\nC".
describe("computeBlockMove", () => {
  it("moves the first block down before the last", () => {
    // move A before C: B, A, C with single blanks
    expect(move("A\n\nB\n\nC", 0, 5)).toBe("B\n\nA\n\nC")
  })

  it("moves a middle block up to the top", () => {
    const s = mk("A\n\nB\n\nC")
    expect(move("A\n\nB\n\nC", s.doc.line(3).from, 1)).toBe("B\n\nA\n\nC")
  })

  it("moves the first block to the end", () => {
    expect(move("A\n\nB\n\nC", 0, null)).toBe("B\n\nC\n\nA")
  })

  it("moves a middle block to the end without a trailing blank line", () => {
    // The end-drop appends after C even though the doc has no trailing blank line.
    const s = mk("A\n\nB\n\nC")
    expect(move("A\n\nB\n\nC", s.doc.line(3).from, null)).toBe("A\n\nC\n\nB")
  })

  it("treats moving the last block to the end as a no-op", () => {
    const s = mk("A\n\nB\n\nC")
    expect(computeBlockMove(s.doc, blockRangeAt(s, s.doc.line(5).from)!, s.doc.length)).toBeNull()
  })

  it("moves the last block up to the top", () => {
    const s = mk("A\n\nB\n\nC")
    expect(move("A\n\nB\n\nC", s.doc.line(5).from, 1)).toBe("C\n\nA\n\nB")
  })

  it("preserves blank lines at the move boundaries", () => {
    const before = "A\n\nB\n\nC"
    for (const out of [move(before, 0, 5), move(before, 0, null), move(before, mk(before).doc.line(5).from, 1)]) {
      expect(nlCount(out)).toBe(nlCount(before))
    }
  })

  it("moves a whole table atom without splitting it", () => {
    const doc = "| A | B |\n| --- | --- |\n| 1 | 2 |\n\npara\n\ntail"
    const s = mk(doc)
    const tbl = blockRangeAt(s, s.doc.line(2).from)!
    const res = computeBlockMove(s.doc, tbl, s.doc.line(7).from)! // before "tail"
    const out = s.update({ changes: res.changes }).state.doc.toString()
    expect(out).toContain("| A | B |\n| --- | --- |\n| 1 | 2 |") // intact
    expect(out.indexOf("para")).toBeLessThan(out.indexOf("| A | B |")) // table now after para
  })

  it("produces a single changeset", () => {
    const s = mk("A\n\nB\n\nC")
    const res = computeBlockMove(s.doc, blockRangeAt(s, 0)!, s.doc.line(5).from)!
    expect(Array.isArray(res.changes)).toBe(true)
  })

  it("is a no-op when dropping a block onto itself", () => {
    const s = mk("A\n\nB")
    expect(computeBlockMove(s.doc, blockRangeAt(s, 0)!, s.doc.line(1).from)).toBeNull()
  })
})
