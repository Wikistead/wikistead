// A failed search or "show all" read leaves `list` empty, and it must then show a failure. It must not say "no spaces
// match". Renders the real cmdk tree and drives the search input.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/SpaceIcon", () => ({ SpaceIcon: () => null }));

let searchIsError = false;
let searchRefetch: ReturnType<typeof vi.fn>;
let byNameIsError = false;
let byNameRefetch: ReturnType<typeof vi.fn>;

vi.mock("../data/queries", () => ({
  useSpaceNameSearch: () => ({ data: { spaces: [], hasMore: false }, isError: searchIsError, refetch: (...a: unknown[]) => searchRefetch(...a) }),
  useSpacesByName: () => ({ data: { pages: [] }, hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn(), isError: byNameIsError, refetch: (...a: unknown[]) => byNameRefetch(...a) }),
}));

const { SpaceSwitcher } = await import("./SpaceSwitcher");

let host: HTMLDivElement;
let root: Root;

function draw(extra: Partial<Parameters<typeof SpaceSwitcher>[0]> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(SpaceSwitcher, {
      spaces: [], currentId: undefined, currentSpace: undefined,
      onSelect: vi.fn(), onNewSpace: vi.fn(),
      ...extra,
    }));
  });
  return host;
}

function openMenu(el: HTMLElement) {
  const btn = el.querySelector('[data-testid="space-switcher"]') as HTMLButtonElement;
  act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

function type(el: HTMLElement, text: string) {
  const input = el.querySelector('[data-testid="space-search"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  searchIsError = false;
  searchRefetch = vi.fn();
  byNameIsError = false;
  byNameRefetch = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe('a failed search/roster read is not "no spaces match"', () => {
  it("an empty successful search shows the no-match message", () => {
    const el = draw();
    openMenu(el);
    type(el, "nothing-matches-this");
    expect(el.querySelector('[data-testid="space-empty"]'), "a real zero-result search reads as no-match").toBeTruthy();
    expect(el.querySelector('[data-testid="space-menu-failed"]')).toBeFalsy();
  });

  it("a failed search shows the failure message instead of no-match", () => {
    searchIsError = true;
    const el = draw();
    openMenu(el);
    type(el, "anything");
    expect(el.querySelector('[data-testid="space-menu-failed"]'), "a failed search must not read as a no-match").toBeTruthy();
    expect(el.querySelector('[data-testid="space-empty"]'), "the two must not both fire").toBeFalsy();
  });

  it("retry refetches the search query while a query is typed", () => {
    searchIsError = true;
    const el = draw();
    openMenu(el);
    type(el, "anything");
    const retry = el.querySelector('[data-testid="space-menu-failed-body-retry"]') as HTMLButtonElement;
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(searchRefetch).toHaveBeenCalledTimes(1);
    expect(byNameRefetch).not.toHaveBeenCalled();
  });

  it('a failed "show all" read shows the failure and retries byName', () => {
    byNameIsError = true;
    const el = draw({ hasMoreSpaces: true }); // showAllEntry only renders when the bounded default may be hiding something
    openMenu(el);
    const showAll = el.querySelector('[data-testid="space-show-all"]') as HTMLElement;
    expect(showAll, "show-all must be offered so expanded can be reached").toBeTruthy();
    act(() => { showAll.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); showAll.click(); });
    expect(el.querySelector('[data-testid="space-menu-failed"]'), "a failed show-all page must render the failure").toBeTruthy();
    const retry = el.querySelector('[data-testid="space-menu-failed-body-retry"]') as HTMLButtonElement;
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(byNameRefetch).toHaveBeenCalledTimes(1);
    expect(searchRefetch).not.toHaveBeenCalled();
  });
});
