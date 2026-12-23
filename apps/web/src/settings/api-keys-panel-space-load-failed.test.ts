// ApiKeysPanel's space picker shows LoadFailed when the roster or search query fails, and never an
// empty list that could lead an admin to issue an unrestricted key.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
// The save bar and leave guard read the router.
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

let rosterIsError = false;
let rosterRefetch: ReturnType<typeof vi.fn>;
let searchIsError = false;
let searchRefetch: ReturnType<typeof vi.fn>;

vi.mock("../data/queries", () => ({
  useCreateApiKey: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useCreateNarrowedApiKey: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useRevokeApiKey: () => ({ mutate: vi.fn(), isPending: false }),
  useAdminRevokeApiKey: () => ({ mutate: vi.fn(), isPending: false }),
  useSpacesPage: () => ({ data: { spaces: [], hasMore: false }, isError: rosterIsError, refetch: (...a: unknown[]) => rosterRefetch(...a) }),
  useSpaceNameSearch: () => ({ data: { spaces: [], hasMore: false }, isError: searchIsError, refetch: (...a: unknown[]) => searchRefetch(...a) }),
}));

const { ApiKeysPanel } = await import("./ApiKeysPanel");

let host: HTMLDivElement;
let root: Root;

function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, null, createElement(ApiKeysPanel, { keys: [], canIssue: true, maxScope: "write", maxAgeDays: null })));
  });
  return host;
}

function openNarrowPanel(el: HTMLElement) {
  const toggle = el.querySelector('[data-testid="api-key-narrow-toggle"]') as HTMLButtonElement;
  act(() => { toggle.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

const nativeInputSetter = () => Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;

beforeEach(() => {
  rosterIsError = false;
  rosterRefetch = vi.fn();
  searchIsError = false;
  searchRefetch = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("API key space picker load failure", () => {
  it("renders the checkbox list when the roster loads", () => {
    const el = draw();
    openNarrowPanel(el);
    expect(el.querySelector('[data-testid="api-key-space-list"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="api-key-space-list-failed"]')).toBeFalsy();
  });

  it("shows LoadFailed when the roster read fails", () => {
    rosterIsError = true;
    const el = draw();
    openNarrowPanel(el);
    expect(el.querySelector('[data-testid="api-key-space-list-failed"]'), "LoadFailed shown").toBeTruthy();
    expect(el.querySelector('[data-testid="api-key-space-list"]'), "checkbox list hidden").toBeFalsy();
  });

  it("retries the roster query when no filter is typed", () => {
    rosterIsError = true;
    const el = draw();
    openNarrowPanel(el);
    const retry = el.querySelector('[data-testid="api-key-space-list-failed-retry"]') as HTMLButtonElement;
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(rosterRefetch).toHaveBeenCalledTimes(1);
    expect(searchRefetch).not.toHaveBeenCalled();
  });

  it("shows LoadFailed for a failed search and retries the search", () => {
    rosterIsError = false;
    searchIsError = true;
    const el = draw();
    openNarrowPanel(el);
    const filterInput = el.querySelector('[data-testid="api-key-space-filter"]') as HTMLInputElement;
    act(() => {
      nativeInputSetter().call(filterInput, "eng");
      filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="api-key-space-list-failed"]'), "LoadFailed shown").toBeTruthy();
    const retry = el.querySelector('[data-testid="api-key-space-list-failed-retry"]') as HTMLButtonElement;
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(searchRefetch, "search retried").toHaveBeenCalledTimes(1);
    expect(rosterRefetch).not.toHaveBeenCalled();
  });
});
