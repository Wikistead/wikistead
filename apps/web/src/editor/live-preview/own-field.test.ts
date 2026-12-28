// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { markdownExtension } from "../markdown-config";
import "../macros";
import { livePreview, displayMode, vimEnabled, atomClipboard } from "./decorations";
import { macroEdit } from "./macro-edit";
import { pasteLinkify } from "./paste-linkify";

// The clipboard handlers of the page run first, so they must leave a field inside the editor alone.
const DOC = ":::note\ntext\n:::\n\n[docs](https://example.com) end";
let view: EditorView;
afterEach(() => { view.destroy(); document.body.replaceChildren(); });

class Box extends WidgetType { toDOM() { const el = document.createElement("div"); el.id = "box"; return el; } }
const box = EditorView.decorations.of(Decoration.set(Decoration.widget({ widget: new Box(), side: 1 }).range(DOC.length)));

function open(anchor: number, head = anchor, mode: "live" | "wysiwyg" = "live"): void {
  view = new EditorView({
    doc: DOC, selection: { anchor, head }, parent: document.body,
    extensions: [markdownExtension(), vimEnabled.of(false), displayMode.of(mode), livePreview, macroEdit, atomClipboard, pasteLinkify(), box],
  });
}
const FIELDS: Record<string, () => HTMLElement> = {
  "a table cell": () => { const td = document.createElement("td"); td.setAttribute("contenteditable", "true"); return td; },
  "an input": () => document.createElement("input"),
  "a text area": () => document.createElement("textarea"),
  "a nested editor": () => { const el = document.createElement("div"); el.setAttribute("contenteditable", "true"); return el; },
};
function fire(type: string, target: HTMLElement, data: Record<string, string> = {}): { data: Record<string, string>; prevented: boolean } {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, { clipboardData: { files: [], setData: (t: string, v: string) => { data[t] = v; }, getData: (t: string) => data[t] ?? "" } });
  target.dispatchEvent(e);
  return { data, prevented: e.defaultPrevented };
}

describe.each(Object.entries(FIELDS))("typing in %s", (_name, make) => {
  const field = () => { const el = make(); document.getElementById("box")!.appendChild(el); return el; };

  it.each(["copy", "cut"])("%s leaves the block around it alone", (type) => {
    open(0);
    expect(fire(type, field())).toEqual({ data: {}, prevented: false });
    expect(view.state.doc.toString()).toBe(DOC);
  });

  it.each(["copy", "cut"])("%s leaves the text selected on the page alone", (type) => {
    const at = DOC.indexOf("[docs]");
    open(at + 1, at + 5, "wysiwyg"); // the link's marks stay hidden, so a copy is widened
    expect(fire(type, field())).toEqual({ data: {}, prevented: false });
    expect(view.state.doc.toString()).toBe(DOC);
  });

  it("paste does not go into the page", () => {
    open(DOC.length);
    expect(fire("paste", field(), { "text/plain": "https://example.com/x" }).prevented).toBe(false);
    expect(view.state.doc.toString()).toBe(DOC);
  });
});

it("still cuts the whole block when nothing in it is being edited", () => {
  open(0);
  expect(fire("cut", view.contentDOM).data["text/plain"]).toBe(":::note\ntext\n:::");
  expect(view.state.doc.toString()).toBe("\n[docs](https://example.com) end");
});
