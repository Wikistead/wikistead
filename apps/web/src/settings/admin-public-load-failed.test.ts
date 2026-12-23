// A failed usePublicSurface() read shows LoadFailed instead of the toggle. Without the `isError` check
// it would render as an editable "off" toggle, and a click could overwrite the real setting.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

let enabled: boolean | undefined;
let isLoading = false;
let isError = false;
let refetch: ReturnType<typeof vi.fn>;
let setMutate: ReturnType<typeof vi.fn>;

vi.mock("../data/queries", () => ({
  usePublicSurface: () => ({ data: enabled, isLoading, isError, refetch: (...a: unknown[]) => refetch(...a) }),
  useSetPublicSurface: () => ({ mutate: (...a: unknown[]) => setMutate(...a), isPending: false }),
  // Other sections on the tab, empty.
  useAdminPublicSpaces: () => ({ data: { spaces: [], truncated: false }, isLoading: false, isError: false, refetch: vi.fn() }),
  useAdminPublicPages: () => ({ data: { pages: [], truncated: false }, isLoading: false, isError: false, refetch: vi.fn() }),
  usePublicCopySetting: () => ({ data: true, isLoading: false, isError: false, refetch: vi.fn() }),
  useSetPublicCopy: () => ({ mutate: vi.fn(), isPending: false }),
  useEmbedProviders: () => ({ data: { providers: [] }, isLoading: false, isError: false, refetch: vi.fn() }),
  useUpdateEmbedProviders: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

const { AdminPublicTab } = await import("./AdminPublicTab");

let host: HTMLDivElement;
let root: Root;

function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(AdminPublicTab))); });
  return host;
}

beforeEach(() => {
  enabled = undefined;
  isLoading = false;
  isError = false;
  refetch = vi.fn();
  setMutate = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("Public surface load failure", () => {
  it("renders an unchecked, editable toggle when the surface is off", () => {
    enabled = false;
    const el = draw();
    const toggle = el.querySelector('[data-testid="public-surface-toggle"]') as HTMLElement;
    expect(toggle).toBeTruthy();
    expect(el.querySelector('[data-testid="admin-public-failed"]')).toBeFalsy();
  });

  it("replaces the toggle with LoadFailed when the read fails", () => {
    isError = true;
    enabled = undefined;
    const el = draw();
    expect(el.querySelector('[data-testid="admin-public-failed"]'), "LoadFailed shown").toBeTruthy();
    expect(el.querySelector('[data-testid="public-surface-row"]'), "toggle hidden").toBeFalsy();
    expect(el.querySelector('[data-testid="public-surface-toggle"]')).toBeFalsy();
  });

  it("refetches on retry without calling the mutation", () => {
    isError = true;
    const el = draw();
    const retry = el.querySelector('[data-testid="admin-public-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(setMutate).not.toHaveBeenCalled();
  });
});
