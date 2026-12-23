// @vitest-environment happy-dom
// Which presses open the viewer. Read-only: a click on the drawing. Editing: only the button.
import { describe, it, expect, afterEach } from "vitest";
import { EditorView, Decoration, WidgetType } from "@codemirror/view";
import { EditorState, StateField } from "@codemirror/state";
import { figureClicks } from "../live-preview/figure-clicks";
import { linkClicks } from "../live-preview/decorations";
import { hardenSvgLinks, markFigure } from "./figure";

const SVG = '<svg viewBox="0 0 100 50"><g><text>label</text></g><a href="https://example.com/x"><text>linked</text></a></svg>';
function figureDom(): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = `<div class="cm-lp-figure-scroll">${SVG}</div>`;
  markFigure(el, { name: () => "Mermaid diagram" });
  return el;
}
class Fig extends WidgetType {
  constructor(readonly make: () => HTMLElement) { super(); }
  toDOM() { return this.make(); }
  ignoreEvent() { return false; }
}
let view: EditorView;
function mount(readOnly: boolean, make = figureDom) {
  const field = StateField.define({
    create: () => Decoration.set([Decoration.widget({ widget: new Fig(make), block: true }).range(0)]),
    update: (v) => v,
    provide: (f) => EditorView.decorations.from(f),
  });
  view = new EditorView({ parent: document.body, state: EditorState.create({ doc: "text", extensions: [field, linkClicks, figureClicks, EditorState.readOnly.of(readOnly)] }) });
  return view.dom;
}
const isOpen = () => !!document.querySelector("[data-testid=figure-viewer]");
const click = (el: Element, init: MouseEventInit = {}) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }));
afterEach(() => {
  (document.querySelector("[data-testid=figure-viewer-close]") as HTMLElement | null)?.click();
  view?.destroy();
  document.body.innerHTML = "";
});

describe("figure clicks", () => {
  it("opens on a click on the drawing in read-only, labelled with the figure's name", () => {
    click(mount(true).querySelector("g text")!);
    expect(document.querySelector("[data-testid=figure-viewer]")?.getAttribute("aria-label")).toBe("Mermaid diagram");
  });
  it("opens only from the button while editing, and the editor never sees the press", () => {
    const dom = mount(false);
    click(dom.querySelector("g text")!);
    expect(isOpen()).toBe(false);
    let seen = 0;
    dom.addEventListener("mousedown", () => { seen++; });
    const button = dom.querySelector<HTMLElement>("[data-testid=figure-enlarge]")!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    button.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // focus, and so the selection, stays where it was
    expect(seen).toBe(0);
    button.click();
    expect(isOpen()).toBe(true);
  });
  it("stays closed in read-only for link clicks, modified clicks and clicks beside the drawing", () => {
    const dom = mount(true);
    click(dom.querySelector("a text")!); expect(isOpen()).toBe(false);
    click(dom.querySelector("g text")!, { ctrlKey: true }); expect(isOpen()).toBe(false);
    click(dom.querySelector(".cm-lp-figure-scroll")!); expect(isOpen()).toBe(false);
  });
  it("stays closed in read-only when a click ends a text selection in the figure", () => {
    const dom = mount(true);
    const text = dom.querySelector("g text")!;
    document.getSelection()!.selectAllChildren(text);
    click(text); expect(isOpen()).toBe(false);
    document.getSelection()!.removeAllRanges();
    click(text); expect(isOpen()).toBe(true);
  });
  it("leaves a linked image to its link in read-only and opens a free one", () => {
    const image = (linked: boolean) => () => {
      const img = document.createElement("img");
      Object.defineProperties(img, { naturalWidth: { value: 10 }, naturalHeight: { value: 10 } });
      markFigure(img, { name: () => "pic" });
      const span = document.createElement("span");
      if (linked) { span.className = "cm-lp-link"; }
      span.appendChild(img);
      return span;
    };
    click(mount(true, image(true)).querySelector("img")!); expect(isOpen()).toBe(false);
    view.destroy();
    click(mount(true, image(false)).querySelector("img")!); expect(isOpen()).toBe(true);
  });
  it("marking twice (a re-paint) keeps one button", () => {
    const el = figureDom(); markFigure(el, { name: () => "again" });
    expect(el.querySelectorAll("[data-testid=figure-enlarge]").length).toBe(1);
  });
});

describe("links inside a diagram", () => {
  const link = (attr: string) => {
    const d = document.createElement("div");
    d.innerHTML = `<svg xmlns:xlink="http://www.w3.org/1999/xlink"><a ${attr} target="_self"><text>x</text></a></svg>`;
    hardenSvgLinks(d.querySelector("svg")!);
    return d.querySelector("a")!;
  };
  it("keeps web, mail and relative links, in a new tab with no opener", () => {
    for (const href of ["https://example.com/", "http://example.com/", "mailto:a@example.com", "/p/abc"]) {
      const a = link(`xlink:href="${href}"`);
      expect(a.getAttribute("href")).toBe(href);
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toContain("noopener");
    }
  });
  it("drops any other scheme, however it is spelled", () => {
    for (const href of ["javascript:alert(1)", "JavaScript:alert(1)", "java&#10;script:alert(1)", " &#1;javascript:alert(1)", "data:text/html,x", "vbscript:x"]) {
      for (const attr of [`href="${href}"`, `xlink:href="${href}"`]) {
        const a = link(attr);
        expect(a.hasAttribute("href"), href).toBe(false);
        expect(a.hasAttribute("xlink:href"), href).toBe(false);
      }
    }
  });
});
