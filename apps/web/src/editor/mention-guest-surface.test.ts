// The `@` member picker (GET /pages/:id/mentionable) is member-only, so a guest cannot list a
// workspace's members. Renders the real <Editor>, types `@`, and checks the fetches on member and
// guest surfaces.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { EditorView } from "@codemirror/view";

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
const fetchMock = vi.fn(async () => new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } }));

function draw(guestSurface: boolean) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(
      createElement(MemoryRouter, null,
        createElement(QueryClientProvider, { client: new QueryClient() },
          createElement(Editor, {
            docName: `d-${guestSurface ? "guest" : "member"}`, pageId: "p1", guestSurface, token: "t", collabUrl: "ws://x",
            apiToken: "bearer-guest" as never, user: { name: "U", color: "#000" }, capability: "edit", editing: true, publishedMd: "",
          }),
        ),
      ),
    );
  });
  act(() => { (captured.opts?.onSynced as (() => void) | undefined)?.(); });
  const dom = host.querySelector(".cm-editor") as HTMLElement | null;
  expect(dom, "the editor mounted a CodeMirror view").not.toBeNull();
  return EditorView.findFromDOM(dom!)!;
}

/** Type `@` at the start of an empty line, as a keystroke would (user event `input.type`). */
async function typeAt(view: EditorView) {
  await act(async () => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: "@" }, selection: { anchor: view.state.doc.length + 1 }, userEvent: "input.type" });
    await new Promise((r) => setTimeout(r, 300)); // the picker debounces its query by 150 ms
  });
}

const mentionRequests = () =>
  fetchMock.mock.calls.map((c) => String((c as unknown[])[0])).filter((u) => u.includes("/mentionable") || u.includes("/members/"));

beforeEach(() => {
  captured.opts = null;
  providerInstance.isSynced = false;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("the `@` member picker is member-only", () => {
  it("requests mentionable members when `@` is typed on a member surface", async () => {
    const view = draw(false);
    expect(view.state.readOnly, "the surface is editable, so a keystroke can trigger").toBe(false);
    await typeAt(view);
    expect(view.state.doc.toString()).toBe("@");
    expect(mentionRequests().some((u) => u.includes("/pages/p1/mentionable")), `requests: ${mentionRequests().join(", ")}`).toBe(true);
  });

  it("requests nothing when `@` is typed on a guest surface", async () => {
    const view = draw(true);
    expect(view.state.readOnly, "the guest surface is editable too, so the keystroke really lands").toBe(false);
    await typeAt(view);
    expect(view.state.doc.toString(), "the `@` stays as typed text").toBe("@");
    expect(mentionRequests(), "no candidate or member-status request leaves a guest surface").toEqual([]);
  });
});
