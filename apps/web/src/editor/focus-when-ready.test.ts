// Somebody asks to edit before the page's text has arrived. The focus and the caret have to be in the text
// as soon as it can be edited. Renders the real <Editor> with a mocked transport and a real Y.Doc.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { EditorView } from "@codemirror/view";
import * as Y from "yjs";

vi.mock("../data/queries", () => ({
  useEmbedProviders: () => ({ data: undefined, isLoading: false }),
  useTitleDictionary: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("./PageEmbedPicker", () => ({ PageEmbedPicker: () => null }));
vi.mock("./EmbedUrlModal", () => ({ EmbedUrlModal: () => null }));
vi.mock("./LinkPromptModal", () => ({ LinkPromptModal: () => null }));
vi.mock("./TagPickerModal", () => ({ TagPickerModal: () => null }));
vi.mock("../sidebar/TemplatePickerDialog", () => ({ TemplatePickerDialog: () => null }));

type Fn = (arg?: unknown) => void;
const transport: { opts: Record<string, unknown> & { document: Y.Doc } } = { opts: null as never };
const provider = { awareness: null, authorizedScope: undefined as string | undefined, isSynced: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), destroy: vi.fn() };
vi.mock("@hocuspocus/provider", () => ({
  WebSocketStatus: { Connecting: "connecting", Connected: "connected", Disconnected: "disconnected" },
  HocuspocusProviderWebsocket: class { destroy = vi.fn(); disconnect = vi.fn(); },
  HocuspocusProvider: class {
    constructor(opts: never) { transport.opts = opts; return Object.assign(provider, { configuration: opts }) as unknown as object; }
  },
}));

const { Editor } = await import("./Editor");

let host: HTMLDivElement;
let root: Root;
const qc = new QueryClient();
const draw = (props: Partial<ComponentProps<typeof Editor>> = {}) => act(() => {
  root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client: qc }, createElement(Editor, {
    docName: "d", pageId: "p1", token: "t", collabUrl: "ws://x", user: { name: "U", color: "#000" },
    capability: "edit", editing: true, publishedMd: null, ...props,
  }))));
});
const view = () => EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
const shared = () => transport.opts.document.getText("content");
/** Another person's text, as the provider applies it. */
const receive = (at: number, text: string) => act(() => transport.opts.document.transact(() => shared().insert(at, text), provider));
const synced = () => act(() => (transport.opts.onSynced as Fn)({ state: true }));

// happy-dom fires selectionchange inside the update that moves the caret. A browser fires it later.
const quiet = (e: Event) => e.stopImmediatePropagation();
beforeEach(() => {
  document.addEventListener("selectionchange", quiet, true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); document.removeEventListener("selectionchange", quiet, true); });

const area = () => host.querySelector<HTMLElement>("[data-pane=preview] > div")!;
const editable = () => view().contentDOM.contentEditable === "true";
const click = (pos: number) => act(() => {
  vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(pos);
  view().scrollDOM.focus(); // as the browser does on a press
  view().contentDOM.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
});
const caret = () => view().state.selection.main.head;

describe("asking to edit before the page has arrived", () => {
  it("puts the caret in a new page without a click", () => {
    const button = document.body.appendChild(document.createElement("button"));
    button.focus();
    draw();
    expect(editable()).toBe(false);
    expect(document.activeElement, "keys no longer reach the button that made the page").toBe(area());
    synced();
    expect(editable()).toBe(true);
    expect(view().hasFocus).toBe(true);
    button.remove();
  });

  it("puts the caret where the click fell, in the text that arrived", () => {
    draw({ publishedMd: "first\nsecond" });
    click(9);
    receive(0, "added\nfirst\nsecond");
    synced();
    expect(view().hasFocus).toBe(true);
    expect(caret()).toBe(15);
  });

  it("starts behind the frontmatter when Edit was pressed without a click", () => {
    draw({ publishedMd: "---\nicon: x\n---\ntext", editing: false });
    receive(0, "---\nicon: x\n---\ntext");
    synced();
    expect(editable()).toBe(false);
    draw({ publishedMd: "---\nicon: x\n---\ntext" });
    expect(view().hasFocus).toBe(true);
    expect(caret()).toBe(16);
  });

  it("leaves the focus where somebody is typing", () => {
    const title = document.body.appendChild(document.createElement("input"));
    title.focus();
    draw();
    synced();
    expect(document.activeElement).toBe(title);
    title.remove();
  });

  it("does not take the focus back from somebody who went elsewhere", () => {
    draw();
    const button = document.body.appendChild(document.createElement("button"));
    button.focus();
    synced();
    expect(document.activeElement).toBe(button);
    button.remove();
  });

  it("does not touch the focus on a page that is only read", () => {
    draw({ editing: false });
    synced();
    expect(host.contains(document.activeElement)).toBe(false);
  });

  it("keeps the focus and the caret when the open editor is rebuilt", () => {
    draw();
    receive(0, "some text");
    synced();
    act(() => { view().dispatch({ selection: { anchor: 4 } }); });
    const before = view();
    draw({ onUploadImage: async () => null });
    expect(view(), "the editor was rebuilt").not.toBe(before);
    expect(view().hasFocus).toBe(true);
    expect(caret()).toBe(4);
  });

  it("says that it is getting ready, from the first moment until the editor is there", () => {
    const says = () => host.querySelector("[data-testid=editor-sync-loading]");
    draw({ capability: "view", preparing: true });
    expect(says(), "while the right to edit is being asked").toBeTruthy();
    draw();
    expect(says()?.getAttribute("role")).toBe("status");
    expect(area().getAttribute("aria-busy")).toBe("true");
    expect(area().getAttribute("aria-label")).toBeTruthy();
    synced();
    expect(says()).toBeNull();
    expect(area().hasAttribute("aria-busy")).toBe(false);
  });
});
