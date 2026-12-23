// Backlinks footer: rendering, collapse, empty/loading/failed states, and where <Editor> mounts it
// (after .cm-content). Guest surfaces never mount it or query backlinks.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import "../i18n";
import i18n from "../i18n";

type Q = { data: { id: string; title: string }[] | undefined; isError: boolean; isLoading?: boolean; refetch: () => void };
const state: { q: Q; calls: (string | null)[] } = {
  q: { data: [], isError: false, refetch: () => {} },
  calls: [],
};

vi.mock("../data/queries", () => ({
  useEmbedProviders: () => ({ data: undefined, isLoading: false }),
  useTitleDictionary: () => ({ data: undefined, isLoading: false }),
  useBacklinks: (pageId: string | null) => {
    state.calls.push(pageId);
    return state.q;
  },
}));
vi.mock("./PageEmbedPicker", () => ({ PageEmbedPicker: () => null }));
vi.mock("./EmbedUrlModal", () => ({ EmbedUrlModal: () => null }));
vi.mock("./LinkPromptModal", () => ({ LinkPromptModal: () => null }));
vi.mock("./TagPickerModal", () => ({ TagPickerModal: () => null }));
vi.mock("../sidebar/TemplatePickerDialog", () => ({ TemplatePickerDialog: () => null }));

const { BacklinksFooter, BACKLINKS_FOOTER_LIMIT } = await import("./backlinks-footer");
const { Editor } = await import("./Editor");

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `b${i}`, title: `Page ${i}` }));

let host: HTMLDivElement;
let root: Root;

function render(el: ReturnType<typeof createElement>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client: new QueryClient() }, el)));
  });
  return host;
}
const $ = (sel: string) => host.querySelector(sel);
const $$ = (sel: string) => Array.from(host.querySelectorAll(sel));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  state.q = { data: [], isError: false, refetch: () => {} };
  state.calls = [];
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("BacklinksFooter rendering", () => {
  it("renders nothing when no page links here (N = 0)", () => {
    state.q = { data: [], isError: false, refetch: () => {} };
    render(createElement(BacklinksFooter, { pageId: "p1" }));
    expect($('[data-testid="backlinks-footer"]')).toBeNull();
    expect(host.textContent).toBe("");
  });

  it("renders nothing while loading", () => {
    state.q = { data: undefined, isError: false, isLoading: true, refetch: () => {} };
    render(createElement(BacklinksFooter, { pageId: "p1" }));
    expect($('[data-testid="backlinks-footer"]')).toBeNull();
  });

  it("titles the section with the count and links each row to its page", () => {
    state.q = { data: [{ id: "a", title: "Alpha" }, { id: "b", title: "" }, { id: "c", title: "Gamma" }], isError: false, refetch: () => {} };
    render(createElement(BacklinksFooter, { pageId: "p1" }));
    expect($('[data-testid="backlinks-footer-title"]')?.textContent).toBe("Links to this page (3)");
    const links = $$('[data-testid^="backlinks-footer-"]').filter((e) => e.tagName === "A") as HTMLAnchorElement[];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/p/a", "/p/b", "/p/c"]);
    expect(links.map((a) => a.textContent)).toEqual(["Alpha", "(untitled)", "Gamma"]);
    expect($('[data-testid="backlinks-footer-toggle"]'), "no collapse control at or below the limit").toBeNull();
  });

  it("shows exactly the rows the server returned", () => {
    state.q = { data: rows(BACKLINKS_FOOTER_LIMIT), isError: false, refetch: () => {} };
    render(createElement(BacklinksFooter, { pageId: "p1" }));
    expect($$("li").length).toBe(BACKLINKS_FOOTER_LIMIT);
    expect($('[data-testid="backlinks-footer-toggle"]')).toBeNull();
  });

  it("collapses beyond 10 behind \"Show N more\" and expands/collapses on click", () => {
    state.q = { data: rows(15), isError: false, refetch: () => {} };
    render(createElement(BacklinksFooter, { pageId: "p1" }));
    expect($('[data-testid="backlinks-footer-title"]')?.textContent).toBe("Links to this page (15)");
    expect($$("li").length).toBe(10);
    const toggle = $('[data-testid="backlinks-footer-toggle"]') as HTMLButtonElement;
    expect(toggle.textContent).toBe("Show 5 more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle.click());
    expect($$("li").length).toBe(15);
    expect(toggle.textContent).toBe("Show less");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => toggle.click());
    expect($$("li").length).toBe(10);
  });

  it("keeps the heading and shows a retry when the fetch fails", () => {
    const refetch = vi.fn();
    state.q = { data: undefined, isError: true, refetch };
    render(createElement(BacklinksFooter, { pageId: "p1" }));
    expect($('[data-testid="backlinks-footer-title"]')?.textContent).toBe("Links to this page");
    const retry = $('[data-testid="backlinks-footer-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => retry.click());
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("reads natural Japanese", async () => {
    await i18n.changeLanguage("ja");
    state.q = { data: rows(12), isError: false, refetch: () => {} };
    render(createElement(BacklinksFooter, { pageId: "p1" }));
    expect($('[data-testid="backlinks-footer-title"]')?.textContent).toBe("このページへのリンク（12）");
    expect($('[data-testid="backlinks-footer-toggle"]')?.textContent).toBe("さらに表示（あと 2 件）");
  });
});

describe("BacklinksFooter mounting through <Editor>", () => {
  const base = {
    docName: "d", pageId: "p1", token: "t", collabUrl: "ws://x",
    user: { name: "U", color: "#000" }, capability: "view" as const, editing: false, publishedMd: "# Title\n\nbody",
  };

  it("places the footer after .cm-content inside the scroller in view mode", () => {
    state.q = { data: rows(2), isError: false, refetch: () => {} };
    render(createElement(Editor, { ...base, backlinksFooter: true }));
    const footer = $('[data-testid="backlinks-footer"]');
    expect(footer, "the footer renders under the page").toBeTruthy();
    const scroller = $(".lp-editor-host > .cm-editor > .cm-scroller")!;
    const content = scroller.querySelector(":scope > .cm-content")!;
    const footerHost = footer!.parentElement!;
    expect(footerHost.className).toBe("wks-backlinks-footer-host");
    expect(footerHost.parentElement, "a direct child of the top-level scroller").toBe(scroller);
    expect(content.contains(footer), "never inside CodeMirror's content DOM (no widget, no doc text)").toBe(false);
    expect(content.compareDocumentPosition(footerHost) & Node.DOCUMENT_POSITION_FOLLOWING, "after the content").toBeTruthy();
    expect(content.textContent).not.toContain("Links to this page");
    expect(state.calls).toContain("p1");
  });

  it("renders no footer and runs no backlinks query when not opted in", () => {
    state.q = { data: rows(2), isError: false, refetch: () => {} };
    render(createElement(Editor, { ...base }));
    expect($('[data-testid="backlinks-footer"]')).toBeNull();
    expect(state.calls).toEqual([]);
    expect(($(".wks-backlinks-footer-host") as HTMLElement | null)?.childElementCount ?? 0, "the host stays empty").toBe(0);
  });

  it("is never mounted or queried on a guest surface, even if opted in", () => {
    state.q = { data: rows(2), isError: false, refetch: () => {} };
    render(createElement(Editor, { ...base, guestSurface: true, backlinksFooter: true }));
    expect($('[data-testid="backlinks-footer"]')).toBeNull();
    expect(state.calls, "no backlinks request from a guest surface").toEqual([]);
  });
});
