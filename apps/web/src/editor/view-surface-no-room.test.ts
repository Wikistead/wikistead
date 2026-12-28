// A reader's page never opens the collaboration room: the room holds the unpublished draft, and the
// server refuses anyone without edit. Renders the real <Editor> with a mocked transport.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

vi.mock("../data/queries", () => ({
  useEmbedProviders: () => ({ data: undefined, isLoading: false }),
  useTitleDictionary: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("./PageEmbedPicker", () => ({ PageEmbedPicker: () => null }));
vi.mock("./EmbedUrlModal", () => ({ EmbedUrlModal: () => null }));
vi.mock("./LinkPromptModal", () => ({ LinkPromptModal: () => null }));
vi.mock("./TagPickerModal", () => ({ TagPickerModal: () => null }));
vi.mock("../sidebar/TemplatePickerDialog", () => ({ TemplatePickerDialog: () => null }));

let opened = 0;
vi.mock("@hocuspocus/provider", () => ({
  WebSocketStatus: { Connecting: "connecting", Connected: "connected", Disconnected: "disconnected" },
  HocuspocusProviderWebsocket: class { constructor() { opened++; } destroy = vi.fn(); },
  HocuspocusProvider: class {
    awareness = null; isSynced = false; configuration = {};
    constructor() { opened++; }
    connect = vi.fn(); on = vi.fn(); off = vi.fn(); destroy = vi.fn();
  },
}));

const { Editor } = await import("./Editor");

let host: HTMLDivElement;
let root: Root;

function draw(capability: "view" | "comment" | "edit", editing: boolean) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, null,
      createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(Editor, {
          docName: "d", pageId: "p1", token: "t", collabUrl: "ws://x",
          user: { name: "U", color: "#000" }, capability, editing, publishedMd: "hello",
        } as never))));
  });
}

beforeEach(() => { opened = 0; vi.stubGlobal("WebSocket", class { constructor() { opened++; } }); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); vi.unstubAllGlobals(); });

describe("the reading surface", () => {
  for (const capability of ["view", "comment"] as const) {
    it(`opens no connection for a person who can ${capability}`, () => {
      for (const editing of [false, true]) {
        draw(capability, editing);
        expect(host.textContent).toContain("hello");
        expect(opened).toBe(0);
        act(() => root.unmount());
        host.remove();
      }
    });
  }

  it("does open one for an editor", () => {
    draw("edit", true);
    expect(opened).toBeGreaterThan(0);
  });
});
