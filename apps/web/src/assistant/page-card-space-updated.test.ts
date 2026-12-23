// @vitest-environment happy-dom
// Assistant page cards show the space and updated time, so same-titled pages can be told apart.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import type { AssistantToolItem } from "./useAssistantChat";

let resolvedSpaces: Record<string, { name: string } | null | undefined> = {};

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({
  useResolvedSpaces: () => ({ data: resolvedSpaces }),
  useAncestorTitles: () => ({ data: {} }), // called unconditionally, and irrelevant to this file's own assertions
}));

afterEach(() => { resolvedSpaces = {}; });

const { ToolResultView } = await import("./AssistantPanel");

function render(item: AssistantToolItem): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(ToolResultView, { item, onOpenPage: () => {} })); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

const listPagesItem = (pages: unknown[]): AssistantToolItem =>
  ({ kind: "tool", id: "t1", name: "list_pages", args: {}, awaitingConfirm: false, result: { pages, nextCursor: null } });

describe("page card space and updated time", () => {
  it("renders the space name and relative updated time", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    const updatedAt = new Date(Date.now() - 3600_000).toISOString(); // 1 hour ago
    const { host, unmount } = render(listPagesItem([
      { id: "p1", title: "Untitled", spaceId: "sp-1", updatedAt },
    ]));
    const card = host.querySelector('[data-testid="assistant-page-card"]') as HTMLElement;
    expect(card, "the card itself must be mounted").toBeTruthy();
    expect(card.innerText, "the card's own visible text must name the space").toContain("Architecture");
    const space = host.querySelector('[data-testid="assistant-page-card-space"]');
    const stamp = host.querySelector('[data-testid="assistant-page-card-updated"]');
    expect(space?.textContent).toBe("Architecture");
    expect(stamp?.getAttribute("datetime")).toBe(updatedAt);
    expect(stamp?.textContent, "a relative-time string, not empty/undefined").toBeTruthy();
    unmount();
  });

  it("distinguishes same-titled cards by space", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" }, "sp-2": { name: "Payments" } };
    const { host, unmount } = render(listPagesItem([
      { id: "p1", title: "Untitled", spaceId: "sp-1", updatedAt: new Date().toISOString() },
      { id: "p2", title: "Untitled", spaceId: "sp-2", updatedAt: new Date().toISOString() },
    ]));
    const cards = Array.from(host.querySelectorAll('[data-testid="assistant-page-card"]')) as HTMLElement[];
    expect(cards.length).toBe(2);
    expect(cards[0]!.innerText).not.toBe(cards[1]!.innerText);
    expect(cards[0]!.innerText).toContain("Architecture");
    expect(cards[1]!.innerText).toContain("Payments");
    unmount();
  });

  // Search hits have no `updatedAt`.
  it("shows the space but no timestamp for a search hit", () => {
    resolvedSpaces = { "sp-1": { name: "Architecture" } };
    const searchItem: AssistantToolItem = { kind: "tool", id: "t2", name: "search", args: {}, awaitingConfirm: false,
      result: { results: [{ id: "p1", title: "Untitled", spaceId: "sp-1" }] } };
    const { host, unmount } = render(searchItem);
    const card = host.querySelector('[data-testid="assistant-page-card"]') as HTMLElement;
    expect(card.innerText).toContain("Architecture");
    expect(host.querySelector('[data-testid="assistant-page-card-updated"]'), "no updatedAt, so no date is shown").toBeNull();
    unmount();
  });
});
