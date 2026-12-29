// The similar-pages "Link" button writes a standard Markdown link. `[[Title]]` is wrong here (only the picker's
// input trigger). Drives the appender the real <Editor> hands its host and reads the Y.Text.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import * as Y from "yjs";
import { EditorView, runScopeHandlers } from "@codemirror/view";

vi.mock("../data/queries", () => ({
  useEmbedProviders: () => ({ data: undefined, isLoading: false }),
  useTitleDictionary: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("./PageEmbedPicker", () => ({ PageEmbedPicker: () => null }));
vi.mock("./EmbedUrlModal", () => ({ EmbedUrlModal: () => null }));
vi.mock("./LinkPromptModal", () => ({ LinkPromptModal: () => null }));
vi.mock("./TagPickerModal", () => ({ TagPickerModal: () => null }));
vi.mock("../sidebar/TemplatePickerDialog", () => ({ TemplatePickerDialog: () => null }));

const captured: { opts: Record<string, unknown> | null } = { opts: null };
const providerInstance = {
  awareness: null,
  authorizedScope: undefined as string | undefined,
  isSynced: false,
  connect: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  destroy: vi.fn(),
};

vi.mock("@hocuspocus/provider", () => ({
  WebSocketStatus: { Connecting: "connecting", Connected: "connected", Disconnected: "disconnected" },
  HocuspocusProviderWebsocket: class { destroy = vi.fn(); },
  HocuspocusProvider: class {
    constructor(opts: Record<string, unknown>) {
      captured.opts = opts;
      return Object.assign(providerInstance, { configuration: opts }) as unknown as object;
    }
  },
}));

const { Editor } = await import("./Editor");

let host: HTMLDivElement;
let root: Root;
type Appender = (pageId: string, title: string) => boolean;

function draw() {
  const linkAppenderRef: { current: Appender | null } = { current: null };
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(
      createElement(MemoryRouter, null,
        createElement(QueryClientProvider, { client: new QueryClient() },
          createElement(Editor, {
            docName: "d-similar-link", pageId: "p1", token: "t", collabUrl: "ws://x", linkAppenderRef,
            apiToken: "bearer-similar" as never, user: { name: "U", color: "#000" }, capability: "edit", editing: true, publishedMd: "",
          }),
        ),
      ),
    );
  });
  const ydoc = captured.opts!.document as Y.Doc;
  const ytext = ydoc.getText("content");
  act(() => { ytext.insert(0, "Body."); });
  act(() => { (captured.opts?.onSynced as () => void)(); });
  return { ydoc, ytext, append: linkAppenderRef.current! };
}

beforeEach(() => { captured.opts = null; });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("writes a link from the similar pages Link button", () => {
  it("appends a standard Markdown link to the page id, escaped as the `[[` picker escapes it", () => {
    const { ytext, append } = draw();
    act(() => { expect(append("abc-123", "Runbook [v2]")).toBe(true); });
    expect(ytext.toString()).toBe("Body.\n[Runbook \\[v2\\]](/p/abc-123)\n");
  });

  it("is one change, so one undo in the editor takes all of it back", () => {
    const { ydoc, ytext, append } = draw();
    let updates = 0;
    ydoc.on("update", () => { updates += 1; });
    act(() => { append("abc-123", "Runbook"); });
    expect(updates).toBe(1);
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => { runScopeHandlers(view, new KeyboardEvent("keydown", { key: "z", ctrlKey: true }), "editor"); });
    expect(ytext.toString()).toBe("Body.");
  });
});
