// @vitest-environment happy-dom
// Which keys are free for moving between panel fields inside a callout/details body, using the real
// nested extension stack with vim() mounted first. Tab is taken by list indent and Ctrl-j/Ctrl-k by the
// open slash palette. A change to any of these bindings shows up here.
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { vim } from "@replit/codemirror-vim";
import { buildLivePreviewExtensions } from "../editor-livepreview";
import "../macros"; // register macros so livePreview resolves fences/directives like the real surface

type VimState = "off" | "insert" | "normal";

function mount(doc: string, vimState: VimState): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(doc.length),
      extensions: [
        // vim() first, as in mountSourceEditor, so its keymap takes precedence.
        ...(vimState !== "off" ? [vim()] : []),
        buildLivePreviewExtensions({}, { nested: true, vim: vimState !== "off", displayMode: "live" }),
      ],
    }),
    parent: document.body,
  });
  view.focus();
  if (vimState === "normal") {
    // codemirror-vim starts in insert mode, and Escape enters normal mode.
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  }
  return view;
}

/** Dispatches a keydown on the contentDOM and reports whether anything consumed it. */
function press(view: EditorView, key: string, mods: KeyboardEventInit = {}): { defaultPrevented: boolean; docChanged: boolean } {
  const before = view.state.doc.toString();
  const evt = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
  view.contentDOM.dispatchEvent(evt);
  return { defaultPrevented: evt.defaultPrevented, docChanged: view.state.doc.toString() !== before };
}

const VIM_STATES: VimState[] = ["off", "insert", "normal"];
// Both prose and list docs: a key free on prose but taken inside a list is only conditionally usable.
const DOCS = { prose: "some plain body text", list: "- item one\n- item two" } as const;

describe("is Tab consumed (listEditing indent/outdent)?", () => {
  for (const vimState of VIM_STATES) {
    for (const [shape, doc] of Object.entries(DOCS) as [keyof typeof DOCS, string][]) {
      it(`vim=${vimState}, doc=${shape}`, () => {
        const view = mount(doc, vimState);
        const { defaultPrevented, docChanged } = press(view, "Tab");
        const consumed = defaultPrevented || docChanged;
        if (shape === "list") {
          expect(consumed, "Tab indents inside a list").toBe(true)
        } else {
          // On prose indentList returns false and nothing else claims Tab.
          expect(consumed, "Tab is free on prose").toBe(false)
        }
      });
    }
  }
});

describe("are Ctrl-j / Ctrl-k consumed (slash palette nav, only while open)?", () => {
  for (const key of ["Ctrl-j", "Ctrl-k"] as const) {
    const domKey = key === "Ctrl-j" ? "j" : "k";
    it(`${key} is free while the palette is closed`, () => {
      const view = mount(DOCS.prose, "off");
      const { defaultPrevented, docChanged } = press(view, domKey, { ctrlKey: true });
      expect(defaultPrevented, `${key} must not be preventDefault'd while the palette is closed`).toBe(false);
      expect(docChanged, `${key} must not itself edit the doc while the palette is closed`).toBe(false);
    });

    it(`${key} is taken once "/" opens the palette`, () => {
      const view = mount("", "off");
      // The palette state derives from the doc, and happy-dom does not type from keydowns, so the "/"
      // is inserted with a dispatch.
      const pos = view.state.selection.main.head;
      view.dispatch({ changes: { from: pos, insert: "/" }, selection: EditorSelection.cursor(pos + 1) });
      const { defaultPrevented } = press(view, domKey, { ctrlKey: true });
      expect(defaultPrevented, `${key} must move the palette selection (consumed) while it is open`).toBe(true);
    });
  }
});

describe("other candidate keys on prose with the palette closed", () => {
  // Not bound by our keymaps. A real dispatch rules out browser or CodeMirror defaults.
  const CANDIDATES: { name: string; key: string; mods: KeyboardEventInit }[] = [
    { name: "Alt-ArrowDown", key: "ArrowDown", mods: { altKey: true } },
    { name: "Alt-ArrowUp", key: "ArrowUp", mods: { altKey: true } },
    { name: "Ctrl-Tab", key: "Tab", mods: { ctrlKey: true } },
  ];
  for (const { name, key, mods } of CANDIDATES) {
    for (const vimState of VIM_STATES) {
      it(`${name}, vim=${vimState}`, () => {
        const view = mount(DOCS.prose, vimState);
        const { defaultPrevented, docChanged } = press(view, key, mods);
        expect(defaultPrevented, `${name} unexpectedly preventDefault'd under vim=${vimState}`).toBe(false);
        expect(docChanged, `${name} unexpectedly changed the doc under vim=${vimState}`).toBe(false);
      });
    }
  }
});
