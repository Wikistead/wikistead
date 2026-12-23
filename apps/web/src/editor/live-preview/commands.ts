import { EditorSelection, type ChangeSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { linkAt, linkLabel, linkUrl } from "./link-at";
import { displayMode, linkPrompt, linkHref } from "./decorations";

// Derived from syntaxTree: @lezer/common is not a direct dependency and the type is not re-exported.
type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

// Formatting commands, each a plain transaction. Inline formats toggle using the syntax tree:
//   - selection inside one formatted node: unwrap it, or split it (`**ab|cd|ef**` → `**ab**cd**ef**`);
//   - mixed or unformatted: absorb same-type nodes and wrap once;
//   - empty selection: insert the pair with the caret between.

// Delimiter nodes of a formatted node, or null if either is missing.
function delimiterMarks(node: SyntaxNode): { open: { from: number; to: number }; close: { from: number; to: number } } | null {
  let open: { from: number; to: number } | null = null;
  let close: { from: number; to: number } | null = null;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (!c.name.endsWith("Mark")) continue;
    if (c.from === node.from) open = { from: c.from, to: c.to };
    if (c.to === node.to) close = { from: c.from, to: c.to };
  }
  return open && close && open.to <= close.from ? { open, close } : null;
}

// Toggle `marker` around each range, matching nodes named in `nodeNames`.
function wrap(view: EditorView, marker: string, nodeNames: readonly string[]): void {
  const { state } = view;
  const tree = syntaxTree(state);
  const tr = state.changeByRange((range) => {
    if (range.empty) {
      return {
        changes: [{ from: range.from, insert: marker + marker }],
        range: EditorSelection.cursor(range.from + marker.length),
      };
    }
    const changes: ChangeSpec[] = [];
    // The formatted node of this type that contains the whole selection, if any.
    let covering: SyntaxNode | null = null;
    for (let n: SyntaxNode | null = tree.resolveInner(range.from, 1); n; n = n.parent) {
      if (nodeNames.includes(n.name) && n.to >= range.to) { covering = n; break; }
    }
    const marks = covering ? delimiterMarks(covering) : null;
    if (covering && marks) {
      const contentFrom = marks.open.to;
      const contentTo = marks.close.from;
      // Nested delimiters do not count: in `***hello***`, selecting "hello" is all of the italic text.
      const markRanges: { from: number; to: number }[] = [];
      tree.iterate({
        from: covering.from,
        to: covering.to,
        enter: (n) => { if (n.name.endsWith("Mark")) markRanges.push({ from: n.from, to: n.to }); },
      });
      const marksOnly = (from: number, to: number): boolean => {
        let pos = from;
        while (pos < to) {
          const m = markRanges.find((r) => r.from <= pos && r.to > pos);
          if (!m) return false;
          pos = m.to;
        }
        return true;
      };
      const coversAllText = range.from <= contentFrom || marksOnly(contentFrom, range.from);
      const coversAllTextEnd = range.to >= contentTo || marksOnly(range.to, contentTo);
      if (coversAllText && coversAllTextEnd) {
        // Whole content selected: unwrap.
        changes.push({ from: marks.open.from, to: marks.open.to }, { from: marks.close.from, to: marks.close.to });
      } else {
        // Part selected: close before and reopen after. At a content edge, move the delimiter so no empty
        // pair is left.
        if (range.from > contentFrom) changes.push({ from: range.from, insert: marker });
        else changes.push({ from: marks.open.from, to: marks.open.to });
        if (range.to < contentTo) changes.push({ from: range.to, insert: marker });
        else changes.push({ from: marks.close.from, to: marks.close.to });
      }
    } else {
      // Mixed or unformatted: absorb intersecting same-type nodes into one wrap.
      let wrapFrom = range.from;
      let wrapTo = range.to;
      tree.iterate({
        from: range.from,
        to: range.to,
        enter: (n) => {
          if (!nodeNames.includes(n.name)) return;
          const m = delimiterMarks(n.node);
          if (!m) return false;
          changes.push({ from: m.open.from, to: m.open.to }, { from: m.close.from, to: m.close.to });
          wrapFrom = Math.min(wrapFrom, n.from);
          wrapTo = Math.max(wrapTo, n.to);
          return false; // do not descend into an absorbed node
        },
      });
      changes.push({ from: wrapFrom, insert: marker }, { from: wrapTo, insert: marker });
    }
    // Keep the selection on the same text.
    const cs = state.changes(changes);
    return {
      changes,
      range: EditorSelection.range(cs.mapPos(range.from, 1), cs.mapPos(range.to, -1)),
    };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true }));
  view.focus();
}

// Prepend `prefix` to every line the selection touches.
function prefixLines(view: EditorView, prefix: string): void {
  const { state } = view;
  const seen = new Set<number>();
  const changes: { from: number; insert: string }[] = [];
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    for (let n = first; n <= last; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      changes.push({ from: state.doc.line(n).from, insert: prefix });
    }
  }
  view.dispatch(state.update({ changes, scrollIntoView: true }));
  view.focus();
}

export const toggleBold = (view: EditorView) => wrap(view, "**", ["StrongEmphasis"]);
export const toggleItalic = (view: EditorView) => wrap(view, "*", ["Emphasis"]);
export const toggleStrikethrough = (view: EditorView) => wrap(view, "~~", ["Strikethrough"]);
export const toggleHighlight = (view: EditorView) => wrap(view, "==", ["Highlight"]); // `==text==` → <mark>
export const toggleInlineCode = (view: EditorView) => wrap(view, "`", ["InlineCode"]);
export const setHeading = (view: EditorView, level = 2) =>
  prefixLines(view, `${"#".repeat(level)} `);
export const toggleBulletList = (view: EditorView) => prefixLines(view, "- ");
// Block inserts for the slash palette are in palette.ts.

// Inline formats shared by the selection toolbar, the `\` palette and the context menu. `mnemonic` is
// the key inside the palette.
export interface InlineFormat { id: string; symbol: string; labelKey: string; mnemonic: string; run: (v: EditorView) => void }
export const INLINE_FORMATS: InlineFormat[] = [
  { id: "bold", symbol: "B", labelKey: "lpToolbar.bold", mnemonic: "b", run: toggleBold },
  { id: "italic", symbol: "I", labelKey: "palette.italic", mnemonic: "i", run: toggleItalic },
  { id: "strike", symbol: "S", labelKey: "palette.strikethrough", mnemonic: "s", run: toggleStrikethrough },
  { id: "highlight", symbol: "H", labelKey: "palette.highlight", mnemonic: "h", run: toggleHighlight },
  { id: "code", symbol: "</>", labelKey: "lpToolbar.inlineCode", mnemonic: "c", run: toggleInlineCode },
  { id: "link", symbol: "Link", labelKey: "lpToolbar.link", mnemonic: "l", run: insertLink },
];

// Replace the whole Link with its label so a partial selection cannot leave `](url)`. Autolinks and
// images are left alone.
export function unlink(view: EditorView): void {
  const { state } = view;
  const sel = state.selection.main;
  const hit = linkAt(state, sel.from, sel.to);
  if (!hit) return;
  const label = linkLabel(state, hit);
  view.dispatch({
    changes: { from: hit.from, to: hit.to, insert: label },
    selection: EditorSelection.cursor(hit.from + label.length),
    scrollIntoView: true,
  });
  view.focus();
}

// Host-supplied upload. It returns null on cancel or failure. Without it there is no image entry.
export type ImageUploader = (file: File, onProgress?: (loaded: number, total: number) => void) => Promise<{ ref: string; alt: string } | null>;

// The stored ref is the attachment id. Presigned URLs are resolved at render time and never persisted.
export function insertImage(view: EditorView, alt: string, ref: string): void {
  view.dispatch(view.state.replaceSelection(`![${alt}](${ref})`));
  view.focus();
}

// Attachments are standard links: `[name](wks-attachment:<id>)`.
export function insertAttachment(view: EditorView, name: string, ref: string): void {
  view.dispatch(view.state.replaceSelection(`[${name}](${ref})`));
  view.focus();
}

// Insert `[text](url)` with "url" selected. In WYSIWYG the markup is hidden, so open the link dialog
// instead. A selection touching a link edits that link. The mode check is here because
// several entry points share this command.
export function insertLink(view: EditorView): void {
  const { state } = view;
  const sel = state.selection.main;
  const hit = linkAt(state, sel.from, sel.to);
  const prompt = state.facet(linkPrompt);
  if (state.facet(displayMode) === "wysiwyg" && prompt) {
    const init = hit && hit.hasUrl
      ? { text: linkLabel(state, hit), url: linkUrl(state, hit), existing: true }
      : hit
        ? null // reference link `[a][ref]`: the dialog would rewrite it inline, so use plain handling
        : { text: state.doc.sliceString(sel.from, sel.to), url: "", existing: false };
    if (init) {
      prompt(init, (r) => {
        if (r.action === "cancel") { view.focus(); return; }
        // Re-resolve on confirm: collaborators may have changed the doc while the dialog was open.
        const now = view.state;
        const nowSel = now.selection.main;
        const nowHit = linkAt(now, nowSel.from, nowSel.to);
        if (r.action === "unlink") {
          if (nowHit) view.dispatch({ changes: { from: nowHit.from, to: nowHit.to, insert: linkLabel(now, nowHit) } });
          view.focus();
          return;
        }
        // Re-check in case the host's dialog does not.
        if (!linkHref(`[x](${r.url})`)) { view.focus(); return; }
        const md = `[${r.text}](${r.url})`;
        const target = nowHit ?? { from: nowSel.from, to: nowSel.to };
        view.dispatch({
          changes: { from: target.from, to: target.to, insert: md },
          selection: EditorSelection.cursor(target.from + md.length),
          scrollIntoView: true,
        });
        view.focus();
      });
      return;
    }
  }
  // Source (or no dialog): inside a link select its URL, or the whole node for a reference link.
  if (hit) {
    view.dispatch({
      selection: hit.hasUrl ? EditorSelection.range(hit.urlFrom, hit.urlTo) : EditorSelection.range(hit.from, hit.to),
      scrollIntoView: true,
    });
    view.focus();
    return;
  }
  const tr = state.changeByRange((range) => {
    const before = "[";
    const mid = "](";
    const url = "url";
    const after = ")";
    const urlStart = range.to + before.length + mid.length;
    return {
      changes: [
        { from: range.from, insert: before },
        { from: range.to, insert: `${mid}${url}${after}` },
      ],
      range: EditorSelection.range(urlStart, urlStart + url.length),
    };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true }));
  view.focus();
}
