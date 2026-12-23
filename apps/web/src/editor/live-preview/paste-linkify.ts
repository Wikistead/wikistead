import { EditorView, ViewPlugin } from "@codemirror/view";
import type { Extension, EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { getCM } from "@replit/codemirror-vim";
import { safeHref } from "../macros/md-render";
import { linkAt, linksTouching } from "./link-at";
import { completeBlockChunk, blockPasteInsert } from "./block-paste";
import { innermostMacroAt, displayMode, syntaxRevealsAt, explicitEntryCovers } from "./decorations";

// Turns a pasted URL or rich link into `[text](url)`. `safeHref` is the only scheme check. Pasted HTML
// goes through DOMParser and only the link's href and text are read.

const BARE_URL = /^https?:\/\/\S+$/i; // explicit http/https scheme only (www./scheme-less → plain paste)

// Escape link syntax so pasted text cannot break out of `[...]` / `(...)`.
export const escLinkText = (s: string): string => s.replace(/[[\]\\]/g, "\\$&");
// Internal page link for the `[[` picker and similar pages. The id stands in for an empty title.
export const pageLinkMarkdown = (pageId: string, title: string | null | undefined): string =>
  `[${escLinkText((title ?? "").trim() || pageId)}](/p/${pageId})`;
const emitHref = (url: string): string => (/[()\s]/.test(url) ? `<${url}>` : url); // angle-wrap if it has ()/space

// href and text when the pasted HTML is exactly one link, else null. Matches `<a href>` and the
// editor's own `<span class="cm-lp-link" data-href>`. DOMParser builds an inert tree.
function singleLink(html: string): { href: string; text: string } | null {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(html, "text/html");
  } catch {
    return null;
  }
  const links = doc.querySelectorAll("a[href], [data-href]");
  if (links.length !== 1) return null;
  const el = links[0]!;
  const bodyText = (doc.body.textContent ?? "").trim();
  const elText = (el.textContent ?? "").trim();
  if (!bodyText || bodyText !== elText) return null; // extra content around the link → leave it to default paste
  return { href: el.getAttribute("href") ?? el.getAttribute("data-href") ?? "", text: elText };
}

// Markdown to insert, or null for the default paste. A URL over selected text labels the link with it.
export function linkifyPaste(input: { text: string; html: string; selectedText: string }): string | null {
  const text = (input.text ?? "").trim();
  const html = input.html ?? "";
  // Rich link paste.
  if (html.includes("<a") || html.includes("data-href")) {
    const link = singleLink(html);
    if (link) {
      const href = safeHref(link.href);
      if (!href) return null; // unsafe scheme: plain-text paste
      return `[${escLinkText(link.text || href)}](${emitHref(href)})`;
    }
  }
  // Bare http/https URL.
  if (BARE_URL.test(text) && safeHref(text)) {
    const anchor = input.selectedText.trim() ? input.selectedText : text;
    return `[${escLinkText(anchor)}](${emitHref(text)})`;
  }
  return null;
}

// Widens a selection that crosses a rendered link to whole links, so copying never yields `hoge](`.
// Exactly one link also gets `<a>` HTML. Null when nothing needs widening. Known gap: a Shift+click in
// a still-collapsed label resolves against the pre-reveal render and can still copy a fragment.
export function linkCopyRange(
  state: EditorState,
  selFrom: number,
  selTo: number,
): { from: number; to: number; plain: string; html?: string } | null {
  const hits = linksTouching(state, selFrom, selTo);
  if (hits.length === 0) return null;
  // Widen only when hidden markers are cut: if every selected line already shows raw text, the plain
  // slice is what the user sees. Same predicates as the marker-hiding decorations, per line.
  const lineRevealedHere = (line: { from: number; to: number }): boolean =>
    explicitEntryCovers(state, line.from, line.to) ||
    syntaxRevealsAt(state.facet(displayMode), state.readOnly, line.from <= selTo && line.to >= selFrom);
  const selectionRevealed = (): boolean => {
    for (let pos = selFrom; ;) {
      const line = state.doc.lineAt(pos);
      if (!lineRevealedHere(line)) return false;
      if (line.to >= selTo) return true;
      pos = line.to + 1;
    }
  };
  if (selectionRevealed()) return null;
  const from = Math.min(selFrom, hits[0]!.from);
  const to = Math.max(selTo, hits[hits.length - 1]!.to);
  const links = hits.length;
  const only: { from: number; to: number } | null = links === 1 ? { from: hits[0]!.from, to: hits[0]!.to } : null;
  const plain = state.sliceDoc(from, to);
  let html: string | undefined;
  if (links === 1 && only && (only as { from: number; to: number }).from === from && (only as { from: number; to: number }).to === to) {
    const m = /^\[([^\]]*)\]\(\s*<?([^)>\s]*)>?[^)]*\)$/.exec(plain);
    const href = m ? safeHref(m[2]!) : null;
    if (m && href) {
      const a = document.createElement("a");
      a.setAttribute("href", href);
      a.textContent = m[1]!;
      html = a.outerHTML;
    }
  }
  return { from, to, plain, html };
}

export function pasteLinkify(): Extension {
  return ViewPlugin.define((view) => {
    let plainNext = false;
    const onKeydown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "v" || e.key === "V")) { plainNext = true; return; }
      // In vim insert mode, keep Ctrl+V from vim so the native paste fires.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "v" || e.key === "V") && getCM(view)?.state.vim?.insertMode) {
        e.stopImmediatePropagation();
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const cd = e.clipboardData;
      const dbg: Record<string, unknown> = {
        fired: true, readOnly: view.state.readOnly, plainNext, hasClipboardData: !!cd, phase: "capture",
        types: cd ? Array.from(cd.types) : [], plain: cd?.getData("text/plain"), htmlLen: cd?.getData("text/html")?.length ?? 0,
      };
      try { (window as unknown as { __wksPasteDebug?: unknown }).__wksPasteDebug = dbg; } catch { /* diag only */ }
      if (view.state.readOnly) { dbg.result = "skip:readOnly"; return; }
      if (plainNext) { plainNext = false; dbg.result = "skip:plainNext(Ctrl+Shift+V)"; return; }
      if (!cd) { dbg.result = "skip:noClipboardData"; return; }
      // Leave the paste to a focused nested island. Testing `activeElement !== contentDOM` is too broad:
      // a context-menu paste can leave focus on the body.
      const ae = document.activeElement as HTMLElement | null;
      dbg.activeElement = ae ? `${ae.tagName}.${ae.className}`.slice(0, 80) : null;
      const inNestedIsland = !!ae && ae !== view.contentDOM && !!ae.closest?.(".cm-lp-table, [data-testid=table-edit], .cm-lp-nested-edit-island, .cm-lp-slot-edit-island");
      if (inNestedIsland) { dbg.result = "skip:nested-focus"; return; }
      const sel = view.state.selection.main;
      // A whole block goes to a line boundary, since mid-line it would break the fence markers.
      if (sel.empty) {
        const chunk = completeBlockChunk(cd.getData("text/plain") ?? "");
        if (chunk != null) {
          const doc = view.state.doc;
          const m = innermostMacroAt(view.state, sel.head);
          const block = m
            ? { fromLineFrom: doc.lineAt(m.from).from, toLineTo: doc.lineAt(Math.min(m.to, doc.length)).to }
            : null;
          const line = doc.lineAt(sel.head);
          const ins = blockPasteInsert(chunk, sel.head, { from: line.from, to: line.to }, block);
          e.preventDefault();
          e.stopImmediatePropagation(); // keep CodeMirror from pasting it too
          view.dispatch({
            changes: { from: ins.at, to: ins.at, insert: ins.insert },
            selection: { anchor: Math.min(ins.cursor, doc.length + ins.insert.length) },
            userEvent: "input.paste",
            scrollIntoView: true,
          });
          dbg.result = "block-paste:line-boundary";
          return;
        }
      }
      const md = linkifyPaste({
        text: cd.getData("text/plain"),
        html: cd.getData("text/html"),
        selectedText: view.state.sliceDoc(sel.from, sel.to),
      });
      dbg.linkifyResult = md;
      if (md == null) { dbg.result = "no-linkify:default-paste"; return; }
      e.preventDefault();
      e.stopImmediatePropagation(); // keep CodeMirror from pasting it too
      // A URL over a selection inside a link replaces that link's URL instead of nesting.
      const hit = linkAt(view.state, sel.from, sel.to);
      if (hit && hit.hasUrl) {
        const pastedUrl = /\]\(([^)]*)\)$/.exec(md)?.[1];
        if (pastedUrl) {
          view.dispatch({
            changes: { from: hit.urlFrom, to: hit.urlTo, insert: pastedUrl },
            selection: { anchor: hit.urlFrom + pastedUrl.length },
            userEvent: "input.paste",
            scrollIntoView: true,
          });
          dbg.result = "linkified:retargeted-existing-link";
          return;
        }
      }
      view.dispatch(view.state.replaceSelection(md), { scrollIntoView: true });
      dbg.result = "linkified:inserted";
    };
    // CodeMirror copies the raw slice, cutting through hidden markers, so widen to whole links.
    const onCopyOrCut = (e: ClipboardEvent) => {
      const isCut = e.type === "cut";
      if (isCut && view.state.readOnly) return;
      const sel = view.state.selection.main;
      if (sel.empty || !e.clipboardData) return;
      const copy = linkCopyRange(view.state, sel.from, sel.to);
      if (!copy) return;
      e.clipboardData.setData("text/plain", copy.plain);
      if (copy.html) e.clipboardData.setData("text/html", copy.html);
      e.preventDefault();
      if (isCut) view.dispatch({ changes: { from: copy.from, to: copy.to, insert: "" }, scrollIntoView: true });
    };
    view.contentDOM.addEventListener("keydown", onKeydown, true);
    view.contentDOM.addEventListener("paste", onPaste, true); // capture: before CodeMirror's handlers
    view.contentDOM.addEventListener("copy", onCopyOrCut, true);
    view.contentDOM.addEventListener("cut", onCopyOrCut, true);
    return {
      destroy() {
        view.contentDOM.removeEventListener("keydown", onKeydown, true);
        view.contentDOM.removeEventListener("paste", onPaste, true);
        view.contentDOM.removeEventListener("copy", onCopyOrCut, true);
        view.contentDOM.removeEventListener("cut", onCopyOrCut, true);
      },
    };
  });
}
