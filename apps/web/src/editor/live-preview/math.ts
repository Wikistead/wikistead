// `$…$` and `$$…$$` math with KaTeX; the source shows when the caret is inside. trust:false, strict,
// and KaTeX builds DOM itself, so user text never reaches innerHTML. `$` inside code is literal.
import { EditorView, Decoration, WidgetType, type DecorationSet } from "@codemirror/view"
import { StateField, EditorState, RangeSetBuilder, type Range } from "@codemirror/state"
import { syntaxTree } from "@codemirror/language"
import katex from "katex"
import { findMathSpans, type MathSpan } from "@wikistead/macro-render"
import { displayMode, syntaxRevealsAt, selectionEverTouched, motionAtomProvider, observeBlockResize } from "./decorations"
import { treeChanged } from "./tree-changed"

// Whether `pos` is inside code, a comment or an address.
function inCode(state: EditorState, pos: number): boolean {
  let n = syntaxTree(state).resolveInner(pos, 1)
  for (; n; n = n.parent as typeof n) {
    if (!n) break
    if (/Code|Comment|^URL$/.test(n.name)) return true
    if (!n.parent) break
  }
  return false
}

export function findMath(state: EditorState): MathSpan[] {
  return findMathSpans(state.doc.toString(), (i) => inCode(state, i))
}

class MathWidget extends WidgetType {
  private ro?: ResizeObserver
  constructor(readonly tex: string, readonly display: boolean) { super() }
  eq(o: MathWidget) { return o.tex === this.tex && o.display === this.display }
  toDOM(view: EditorView) {
    const el = document.createElement(this.display ? "div" : "span")
    el.className = this.display ? "cm-lp-math cm-lp-math-block" : "cm-lp-math cm-lp-math-inline"
    el.setAttribute("data-testid", this.display ? "math-block" : "math-inline")
    // throwOnError:false renders an error node instead of throwing on a bad formula.
    try {
      katex.render(this.tex, el, { displayMode: this.display, throwOnError: false, trust: false, strict: "warn" })
    } catch {
      el.textContent = this.display ? `$$${this.tex}$$` : `$${this.tex}$`
    }
    // Block widget: report height through the shared ResizeObserver or vertical motion below drifts.
    if (this.display) this.ro = observeBlockResize(view, el)
    return el
  }
  destroy() { this.ro?.disconnect(); this.ro = undefined }
  ignoreEvent() { return false }
}

function rangeRevealed(state: EditorState, from: number, to: number): boolean {
  return syntaxRevealsAt(
    state.facet(displayMode),
    state.readOnly,
    // The initial selection is not a user caret (see selectionTouched).
    selectionEverTouched(state) && state.selection.ranges.some((r) => r.from <= to && r.to >= from),
  )
}

function buildMath(state: EditorState): { deco: DecorationSet; atomic: DecorationSet; blocks: { from: number; to: number }[] } {
  const all: Range<Decoration>[] = []
  const hidden: Range<Decoration>[] = []
  const blocks: { from: number; to: number }[] = [] // display ($$) atoms only, for motion
  for (const m of findMath(state)) {
    if (rangeRevealed(state, m.from, m.to)) continue // caret inside: show raw TeX
    const w = Decoration.replace({ widget: new MathWidget(m.tex, m.display), block: m.display })
    all.push(w.range(m.from, m.to))
    hidden.push(Decoration.replace({}).range(m.from, m.to))
    if (m.display) blocks.push({ from: m.from, to: m.to })
  }
  const by = (a: Range<Decoration>, b: Range<Decoration>) => a.from - b.from
  const b1 = new RangeSetBuilder<Decoration>(); all.sort(by).forEach((r) => b1.add(r.from, r.to, r.value))
  const b2 = new RangeSetBuilder<Decoration>(); hidden.sort(by).forEach((r) => b2.add(r.from, r.to, r.value))
  return { deco: b1.finish(), atomic: b2.finish(), blocks }
}

export const mathField = StateField.define<{ deco: DecorationSet; atomic: DecorationSet; blocks: { from: number; to: number }[] }>({
  create: (state) => buildMath(state),
  update(value, tr) {
    if (tr.docChanged || tr.selection || treeChanged(tr)) return buildMath(tr.state)
    if (tr.startState.facet(displayMode) !== tr.state.facet(displayMode)) return buildMath(tr.state)
    return value
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.deco),
    EditorView.atomicRanges.of((view) => view.state.field(f).atomic),
    // Used by blockEntry so j/k step over display math.
    motionAtomProvider.of((state) => state.field(f).blocks),
  ],
})
