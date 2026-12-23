// @vitest-environment happy-dom
// Assistant page cards: the search snippet as an excerpt, and the breadcrumb. Only search hits
// carry `snippet`. list_pages results do not.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import type { AssistantToolItem } from "./useAssistantChat";

let resolvedSpaces: Record<string, { name: string } | null | undefined> = {};
let ancestorTitles: Record<string, { id: string; title: string }[]> = {};

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({
  useResolvedSpaces: () => ({ data: resolvedSpaces }),
  useAncestorTitles: () => ({ data: ancestorTitles }),
}));

afterEach(() => { resolvedSpaces = {}; ancestorTitles = {}; });

const { ToolResultView } = await import("./AssistantPanel");

function render(item: AssistantToolItem): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(ToolResultView, { item, onOpenPage: () => {} })); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

const searchItem = (results: unknown[]): AssistantToolItem =>
  ({ kind: "tool", id: "t1", name: "search", args: {}, awaitingConfirm: false, result: { results, nextCursor: null } });
const listPagesItem = (pages: unknown[]): AssistantToolItem =>
  ({ kind: "tool", id: "t2", name: "list_pages", args: {}, awaitingConfirm: false, result: { pages, nextCursor: null } });

describe("page card excerpt", () => {
  it("renders the snippet of a search result", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    const { host, unmount } = render(searchItem([
      { id: "p1", title: "Design doc", spaceId: "sp-1", snippet: "…the migration plan covers three phases…" },
    ]));
    const card = host.querySelector('[data-testid="assistant-page-card"]') as HTMLElement;
    expect(card, "the card itself must be mounted").toBeTruthy();
    const snippet = host.querySelector('[data-testid="assistant-page-card-snippet"]');
    expect(snippet?.textContent).toBe("…the migration plan covers three phases…");
    expect(card.innerText, "the excerpt is part of the card's own visible text").toContain("migration plan");
    unmount();
  });

  it("renders no excerpt for a list_pages result", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    const { host, unmount } = render(listPagesItem([
      { id: "p1", title: "Design doc", spaceId: "sp-1", updatedAt: new Date().toISOString() },
    ]));
    expect(host.querySelector('[data-testid="assistant-page-card-snippet"]'), "no snippet was provided -- none must be invented").toBeNull();
    unmount();
  });

  it("renders no excerpt for a search hit without a snippet", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    const { host, unmount } = render(searchItem([{ id: "p1", title: "Design doc", spaceId: "sp-1" }]));
    expect(host.querySelector('[data-testid="assistant-page-card-snippet"]')).toBeNull();
    unmount();
  });
});

describe("page card breadcrumb", () => {
  it("renders resolved ancestors root-first above the title", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    ancestorTitles = { p1: [{ id: "a1", title: "Runbooks" }, { id: "a2", title: "2026 Migration" }] };
    const { host, unmount } = render(searchItem([{ id: "p1", title: "Design doc", spaceId: "sp-1" }]));
    const crumb = host.querySelector('[data-testid="assistant-page-card-breadcrumb"]');
    expect(crumb?.textContent).toBe("Runbooks / 2026 Migration");
    const card = host.querySelector('[data-testid="assistant-page-card"]') as HTMLElement;
    expect(card.innerText).toContain("Runbooks");
    unmount();
  });

  // `[]` covers root pages and pages whose restricted ancestors were truncated.
  it("renders no breadcrumb row for a page without ancestors", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    ancestorTitles = { p1: [] };
    const { host, unmount } = render(searchItem([{ id: "p1", title: "Design doc", spaceId: "sp-1" }]));
    expect(host.querySelector('[data-testid="assistant-page-card-breadcrumb"]')).toBeNull();
    unmount();
  });

  it("renders no breadcrumb while ancestors are loading", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    ancestorTitles = {}; // p1 not present -- still loading, or the batch answered other ids only
    const { host, unmount } = render(searchItem([{ id: "p1", title: "Design doc", spaceId: "sp-1" }]));
    expect(host.querySelector('[data-testid="assistant-page-card-breadcrumb"]')).toBeNull();
    unmount();
  });
});
