import { EditorView, minimalSetup } from "codemirror";
import { EditorState, type Extension } from "@codemirror/state";
import { vim, getCM } from "@replit/codemirror-vim";
import { yCollab } from "y-codemirror.next";
import { cmSelectionTheme } from "../../styles/cm-theme";

// Small CodeMirror editor for macro source panes and layout slot islands, using only @codemirror
// libraries.
//
// It holds its own doc and commits through `save` on blur: binding to the page's Y.Text would be a
// second CRDT on the same text, and per-keystroke commits would re-mount the widget mid-typing. With
// opts.collab it binds to a temporary shared Y.Text instead.
//
// Escape bubbles to the host widget, which owns exit.

export interface SourceEditorHandle {
  readonly view: EditorView;
  getValue(): string;
  focus(): void;
  // First Escape leaves insert mode. Only normal-mode Escape exits.
  inVimInsert(): boolean;
  destroy(): void;
}

export interface SourceEditorOptions {
  parent: HTMLElement;
  doc: string;
  dark: boolean;
  testid: string;
  vim?: boolean; // same engine, own state
  // Host extensions, passed in so this file imports no host code.
  extraExtensions?: Extension[];
  // Default is the code face. Slot islands pass their own.
  theme?: Extension;
  // Slot islands only: Chrome blurs with null relatedTarget when an update replaces the caret's node,
  // so wait a tick and restore focus. Source panes can't use it: their Escape exit needs the
  // synchronous commit on blur.
  guardTeardownBlur?: boolean;
  // Shared temporary Y.Text for a co-edited island, never the page's own.
  collab?: { text: import("yjs").Text; awareness: unknown };
  onInput: (value: string) => void; // drives the preview
  onCommit: (value: string) => void; // on blur, via save()
}

// No min-height. An empty doc is still one line, so it stays clickable.
// doc is still one line tall so it stays clickable. Font size inherits from the host editor.
const baseTheme = EditorView.theme({
  "&": { fontSize: "inherit", background: "transparent" },
  ".cm-content": { fontFamily: "var(--font-code)", padding: "6px 8px" },
  ".cm-scroller": { fontFamily: "var(--font-code)", lineHeight: "1.5" },
  "&.cm-focused": { outline: "none" },
});

export function mountSourceEditor(opts: SourceEditorOptions): SourceEditorHandle {
  const view = new EditorView({
    parent: opts.parent,
    state: EditorState.create({
      doc: opts.collab ? opts.collab.text.toString() : opts.doc,
      extensions: [
        // First, so sync and undo sit under the rest.
        ...(opts.collab ? [yCollab(opts.collab.text, opts.collab.awareness)] : []),
 // first for precedence
        ...(opts.vim ? [vim()] : []),
        ...(opts.extraExtensions ?? []), // before minimalSetup so its keymap wins
        minimalSetup,
        EditorView.lineWrapping,
        opts.theme ?? baseTheme,
        // After the caller's theme, or CM's light selection colour shows on dark surfaces.
        cmSelectionTheme,
        // This facet picks CM's dark base theme.
        EditorView.darkTheme.of(!!opts.dark),
        EditorView.updateListener.of((u) => { if (u.docChanged) opts.onInput(u.state.doc.toString()); }),
        // Commit on blur, unless focus stays in this subtree.
        EditorView.domEventHandlers({ blur: (e, v) => {
          const to = e.relatedTarget as Node | null;
          if (to && v.dom.contains(to)) return false;
          // Nor for a macro modal opened from here: committing would destroy this editor and lose the modal's
          // save.
          if (to && (to as HTMLElement).closest?.("[data-testid=macro-modal], .wks-macro-modal")) return false;
          if (opts.guardTeardownBlur && to === null) {
            setTimeout(() => {
              if (!v.dom.isConnected) return; // destroyed meanwhile
              if (v.hasFocus || v.dom.contains(document.activeElement)) return; // focus came back
              // The modal may take focus a tick later.
              if (document.activeElement?.closest?.("[data-testid=macro-modal], .wks-macro-modal")) return;
              if (document.activeElement === document.body || document.activeElement === null) { v.focus(); return; }
              opts.onCommit(v.state.doc.toString()); // focus really left
            }, 0);
            return false;
          }
          opts.onCommit(v.state.doc.toString());
          return false;
        } }),
      ],
    }),
  });
  // On the editable element, for tests.
  view.contentDOM.setAttribute("data-testid", opts.testid);
  view.contentDOM.setAttribute("spellcheck", "false");
  return {
    view,
    getValue: () => view.state.doc.toString(),
    focus: () => view.focus(),
    inVimInsert: () => { try { return !!getCM(view)?.state?.vim?.insertMode; } catch { return false; } },
    destroy: () => view.destroy(),
  };
}
