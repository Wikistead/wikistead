// Editor.tsx's mount effect uses `showEditable`, so the surface is not editable before the
// connection syncs. Renders the real <Editor> and checks the mounted contentEditable.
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

type Cb = (arg?: unknown) => void;
const cb = (name: string): Cb => captured.opts?.[name] as Cb;

let host: HTMLDivElement;
let root: Root;
const qc = new QueryClient();

function draw(EditorComp: typeof Editor, docName: string) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(
      createElement(MemoryRouter, null,
        createElement(QueryClientProvider, { client: qc },
          createElement(EditorComp, {
            docName, pageId: "p1", token: "t", collabUrl: "ws://x",
            user: { name: "U", color: "#000" }, capability: "edit", editing: true, publishedMd: "hello",
          }),
        ),
      ),
    );
  });
  return host;
}

const contentEditableOf = (el: HTMLElement) => (el.querySelector(".cm-content") as HTMLElement | null)?.contentEditable;

beforeEach(() => {
  captured.opts = null;
  providerInstance.isSynced = false;
  providerInstance.authorizedScope = undefined;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("Editor.tsx mount effect uses showEditable", () => {
  it("mounts read-only before sync and editable after", () => {
    const el = draw(Editor, "d1");
    expect(contentEditableOf(el), "pre-sync: not editable").toBe("false");
    act(() => { cb("onSynced")?.(); });
    expect(contentEditableOf(el), "post-sync: editable").not.toBe("false");
  });
});
