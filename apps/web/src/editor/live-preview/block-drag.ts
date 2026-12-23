// Drag-to-reorder for top-level blocks: a grip left of the hovered block, one transaction per move
// (block-move.ts). Grip and drop indicator are display-only.
import { EditorView, Decoration, ViewPlugin, type DecorationSet, type PluginValue, type ViewUpdate } from "@codemirror/view"
import { ICON_GRIP } from "../macros/md-render"
import { StateField, StateEffect, RangeSet, type Extension } from "@codemirror/state"
import { blockRangeAt, computeBlockMove } from "./block-move"

// ── drop indicator ──────────────────────────────────────────────────────────
const setDropTarget = StateEffect.define<number | null>() // a line-start offset, or null
const dropLine = Decoration.line({ class: "cm-lp-block-droptarget" })
// doc.length means "append", drawn as a bottom border on the last line.
const dropLineEnd = Decoration.line({ class: "cm-lp-block-droptarget-end" })
const dropField = StateField.define<DecorationSet>({
  create: () => RangeSet.empty,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (e.is(setDropTarget)) {
        if (e.value == null) return RangeSet.empty
        const doc = tr.state.doc
        return e.value >= doc.length
          ? RangeSet.of([dropLineEnd.range(doc.lineAt(doc.length).from)])
          : RangeSet.of([dropLine.range(doc.lineAt(e.value).from)])
      }
    }
    return deco.map(tr.changes)
  },
  provide: (f) => EditorView.decorations.from(f),
})

// Whether only blank lines follow `blockTo`.
function isLastContentBlock(view: EditorView, blockTo: number): boolean {
  const doc = view.state.doc
  for (let n = doc.lineAt(blockTo).number + 1; n <= doc.lines; n++) {
    if (doc.line(n).text.trim() !== "") return false
  }
  return true
}

// The lower half of the last block also appends, so dropping at the end needs no trailing blank line.
function targetUnder(view: EditorView, clientX: number, clientY: number): number {
  const pos = view.posAtCoords({ x: clientX, y: clientY })
  if (pos == null) return view.state.doc.length // below the last line ⇒ append
  const block = blockRangeAt(view.state, pos)
  if (block && isLastContentBlock(view, block.to)) {
    const top = view.coordsAtPos(block.from)?.top
    const bottom = view.coordsAtPos(block.to)?.bottom
    if (top != null && bottom != null && clientY > (top + bottom) / 2) return view.state.doc.length
  }
  return block ? block.from : view.state.doc.line(view.state.doc.lineAt(pos).number).from
}

// `srcFrom` is re-resolved on drop in case a concurrent edit moved the block. The pointer is captured
// to the grip, or block widgets would swallow pointermove and receive the click.
function startDrag(view: EditorView, srcFrom: number, e: PointerEvent, grip: HTMLElement): void {
  e.preventDefault()
  e.stopPropagation()
  try { grip.setPointerCapture(e.pointerId) } catch { /* capture unsupported */ }
  const move = (ev: PointerEvent) => view.dispatch({ effects: setDropTarget.of(targetUnder(view, ev.clientX, ev.clientY)) })
  const up = (ev: PointerEvent) => {
    grip.removeEventListener("pointermove", move)
    grip.removeEventListener("pointerup", up)
    try { grip.releasePointerCapture(ev.pointerId) } catch { /* already released */ }
    view.dispatch({ effects: setDropTarget.of(null) })
    const src = blockRangeAt(view.state, srcFrom)
    if (!src) return
    const target = targetUnder(view, ev.clientX, ev.clientY)
    const res = computeBlockMove(view.state.doc, src, target)
    if (res) view.dispatch({ changes: res.changes })
  }
  // Captured events go to the grip.
  grip.addEventListener("pointermove", move)
  grip.addEventListener("pointerup", up)
}

// One grip that follows the hovered top-level block. Not shown in Reading mode.
const GRIP_GAP = 10 // px between the grip and the block's left edge
class HoverGrip implements PluginValue {
  private grip: HTMLElement
  private from = -1
  private dragging = false
  private onMove: (e: MouseEvent) => void
  private onLeave: () => void
  private onScroll: () => void
  constructor(private view: EditorView) {
    const grip = document.createElement("div")
    grip.className = "cm-lp-block-grip"
    grip.innerHTML = ICON_GRIP // trusted constant SVG
    grip.dataset.tip = "Drag to move this block"
    grip.setAttribute("data-testid", "block-grip")
    grip.style.display = "none"
    grip.addEventListener("mousedown", (e) => e.preventDefault()) // keep the caret and selection
    grip.addEventListener("pointerdown", (e) => {
      if (this.from < 0) return
      this.dragging = true
      startDrag(this.view, this.from, e, grip)
      const done = () => { this.dragging = false; grip.removeEventListener("pointerup", done) }
      grip.addEventListener("pointerup", done)
    })
    this.grip = grip
    view.dom.appendChild(grip)
    this.onMove = (e) => this.position(e)
    this.onLeave = () => { if (!this.dragging) this.hide() }
    // Hide on scroll: the grip only moves on mousemove, so it would sit beside one block while still
    // targeting another.
    this.onScroll = () => { if (!this.dragging) this.hide() }
    // Capture phase: block widgets may stop propagation.
    view.dom.addEventListener("mousemove", this.onMove, true)
    view.dom.addEventListener("mouseleave", this.onLeave)
    // Scroll events do not bubble, so capture. The page itself may also be the scroller.
    view.dom.addEventListener("scroll", this.onScroll, true)
    window.addEventListener("scroll", this.onScroll, true)
  }
  private hide() { this.grip.style.display = "none"; this.from = -1 }
  // position() never runs while read-only, so remove the grip here. position() re-appends it.
  update(u: ViewUpdate) {
    if (u.state.readOnly && !u.startState.readOnly && !this.dragging) { this.hide(); this.grip.remove() }
  }
  // The block's top-level element under cm-content (a `.cm-line` or a widget wrapper).
  private blockEl(from: number): HTMLElement | null {
    const content = this.view.contentDOM
    let el: HTMLElement | null = (() => { const d = this.view.domAtPos(from); return (d.node.nodeType === 3 ? d.node.parentElement : d.node) as HTMLElement | null })()
    while (el && el.parentElement !== content) el = el.parentElement
    return el
  }
  // The top-level cm-content child under a viewport point, if any.
  private blockElUnder(x: number, y: number): HTMLElement | null {
    const content = this.view.contentDOM
    let el = document.elementFromPoint(x, y) as HTMLElement | null
    while (el && el !== content && el.parentElement !== content) el = el.parentElement
    return el && el.parentElement === content ? el : null
  }
  private position(e: MouseEvent) {
    if (this.dragging || this.view.state.readOnly) return
    if (e.target === this.grip) return
    // Element under the pointer first: posAtCoords can return null over a widget's SVG.
    let el = this.blockElUnder(e.clientX, e.clientY)
    let pos: number | null = null
    if (el) { try { pos = this.view.posAtDOM(el) } catch { pos = null } }
    if (pos == null) { pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY }, false); el = null }
    if (pos == null) return this.hide()
    const block = blockRangeAt(this.view.state, pos)
    if (!block) return this.hide()
    if (block.from === this.from && this.grip.style.display !== "none") return
    const anchor = this.blockEl(block.from) ?? el
    if (!anchor) return this.hide()
    const b = anchor.getBoundingClientRect()
    const dom = this.view.dom.getBoundingClientRect()
    // Append before measuring offsetWidth, which is 0 while detached.
    if (!this.grip.isConnected) this.view.dom.appendChild(this.grip)
    this.grip.style.display = "flex"
    this.grip.style.top = `${Math.round(b.top - dom.top)}px`
    this.grip.style.left = `${Math.round(Math.max(0, b.left - dom.left - this.grip.offsetWidth - GRIP_GAP))}px`
    this.from = block.from
  }
  destroy() {
    this.view.dom.removeEventListener("mousemove", this.onMove, true)
    this.view.dom.removeEventListener("mouseleave", this.onLeave)
    this.view.dom.removeEventListener("scroll", this.onScroll, true)
    window.removeEventListener("scroll", this.onScroll, true)
    this.grip.remove()
  }
}
const hoverGrip = ViewPlugin.fromClass(HoverGrip)

export const blockDrag: Extension = [dropField, hoverGrip]
