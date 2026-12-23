// A connection that never syncs escalates the pre-sync loading banner to a failure banner with a
// retry button after a stall delay. Renders the real <Editor> with a mocked transport.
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
// The palette dialogs Editor.tsx always mounts pull unrelated data hooks, so stub them out.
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

function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(
      createElement(MemoryRouter, null,
        createElement(QueryClientProvider, { client: qc },
          createElement(Editor, {
            docName: "d", pageId: "p1", token: "t", collabUrl: "ws://x",
            user: { name: "U", color: "#000" }, capability: "edit", editing: true, publishedMd: "hello",
          }),
        ),
      ),
    );
  });
  return host;
}

beforeEach(() => {
  captured.opts = null;
  providerInstance.isSynced = false;
  providerInstance.authorizedScope = undefined;
  providerInstance.connect.mockClear();
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
});

describe("the pre-sync banner escalates to a named failure and retry after a stall", () => {
  it("shows the ordinary loading banner right away, and still does just under the stall delay", () => {
    const el = draw();
    expect(el.querySelector('[data-testid="editor-sync-loading"]'), "the ordinary loading banner").toBeTruthy();
    expect(el.querySelector('[data-testid="editor-sync-failed"]')).toBeFalsy();
    act(() => { vi.advanceTimersByTime(9_999); });
    expect(el.querySelector('[data-testid="editor-sync-loading"]'), "still ordinary just under the delay").toBeTruthy();
    expect(el.querySelector('[data-testid="editor-sync-failed"]')).toBeFalsy();
  });

  it("escalates to the failed banner when the connection stays connecting past the delay", () => {
    const el = draw();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(el.querySelector('[data-testid="editor-sync-failed"]'), "the stalled banner must replace the loading one").toBeTruthy();
    expect(el.querySelector('[data-testid="editor-sync-loading"]')).toBeFalsy();
  });

  it("the retry button calls the provider's own connect()", () => {
    const el = draw();
    act(() => { vi.advanceTimersByTime(10_000); });
    const retry = el.querySelector('[data-testid="editor-sync-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(providerInstance.connect).toHaveBeenCalledTimes(1);
  });

  it("clears the loading banner without failing when sync completes before the delay", () => {
    const el = draw();
    act(() => { vi.advanceTimersByTime(3_000); });
    act(() => { cb("onSynced")?.(); });
    expect(el.querySelector('[data-testid="editor-sync-loading"]'), "the banner is gone once synced").toBeFalsy();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(el.querySelector('[data-testid="editor-sync-failed"]'), "a stall timer from before the sync landed must not fire after it").toBeFalsy();
  });

  it("does not escalate a read-only refusal to the retry banner", () => {
    const el = draw();
    act(() => {
      cb("onStatus")?.({ status: "connected" });
      providerInstance.authorizedScope = "readonly";
      cb("onAuthenticated")?.();
    });
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(el.querySelector('[data-testid="editor-sync-loading"]'), "still the ordinary banner, not escalated").toBeTruthy();
    expect(el.querySelector('[data-testid="editor-sync-failed"]')).toBeFalsy();
  });
});
