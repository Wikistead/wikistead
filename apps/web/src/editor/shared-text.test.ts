// @vitest-environment happy-dom
// Undo takes back what this person did, never what another person wrote meanwhile.
import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import { Vim, getCM, vim } from "@replit/codemirror-vim";
import { sharedText } from "./shared-text";

const views: EditorView[] = [];
afterEach(() => { for (const v of views.splice(0)) v.destroy(); document.body.replaceChildren(); });

function editor(text: string) {
  const ytext = new Y.Doc().getText("content");
  ytext.insert(0, text);
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: text, extensions: [vim(), minimalSetup, sharedText(ytext, null)] }) });
  views.push(view);
  return { view, ytext };
}
const type = (view: EditorView, at: number, insert: string) => view.dispatch({ changes: { from: at, insert }, userEvent: "input.type" });

const UNDO: [string, (v: EditorView) => void][] = [
  ["Ctrl+Z", (v) => { runScopeHandlers(v, new KeyboardEvent("keydown", { key: "z", ctrlKey: true }), "editor"); }],
  ["vim's u", (v) => { Vim.handleKey(getCM(v)!, "u", "user"); }],
  ["the browser's own undo command", (v) => { v.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true })); }],
];

describe("undo while another person writes", () => {
  for (const [name, undo] of UNDO) {
    it(`${name} takes back the own text and leaves the other person's`, () => {
      const { view, ytext } = editor("start\n");
      type(view, 0, "mine ");
      ytext.insert(ytext.length, "theirs");
      undo(view);
      expect(ytext.toString()).toBe("start\ntheirs");
      expect(view.state.doc.toString()).toBe("start\ntheirs");
      undo(view); // nothing of one's own is left
      expect(ytext.toString()).toBe("start\ntheirs");
    });
  }

  it("leaves another person's change of the same length", () => {
    const { view, ytext } = editor("- [ ] task\n");
    ytext.doc!.transact(() => { ytext.delete(3, 1); ytext.insert(3, "x"); });
    UNDO[0]![1](view);
    expect(ytext.toString()).toBe("- [x] task\n");
  });

  it("takes back an own change of the same length", () => {
    const { view, ytext } = editor("- [ ] task\n");
    view.dispatch({ changes: { from: 3, to: 4, insert: "x" } });
    UNDO[0]![1](view);
    expect(ytext.toString()).toBe("- [ ] task\n");
  });
});

describe("binding an editor to a shared text", () => {
  it("goes through sharedText everywhere", () => {
    const src = join(import.meta.dirname, "..");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(200);
    expect(files.filter((f) => /\byCollab\(|\bySync\b/.test(readFileSync(join(src, f), "utf8")))).toEqual(["editor/shared-text.ts"]);
  });
});
