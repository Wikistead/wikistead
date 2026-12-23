// @vitest-environment happy-dom
// The branding tab's save behaviour: accent swatches and the mail-language radios save on change with
// no success toast. The workspace name is on General (workspace-name-section.test.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ isAdmin: true }) }));

type MutateOpts = { onSuccess?: () => void; onError?: (e: unknown) => void };
const update = vi.fn((_body: unknown, opts?: MutateOpts) => { opts?.onSuccess?.(); });
const setLang = vi.fn((_v: unknown, opts?: MutateOpts) => { opts?.onSuccess?.(); });
vi.mock("../data/queries", () => ({
  useBranding: () => ({ data: { productName: "Wikistead", displayName: "Acme", accentKey: "blue", logoUrl: null }, isError: false, refetch: vi.fn() }),
  useEntitlements: () => ({ data: { branding: true }, isError: false }),
  useUpdateTenantBranding: () => ({ isPending: false, mutate: update }),
  useUploadTenantLogo: () => ({ isPending: false, mutate: vi.fn() }),
  useRemoveTenantLogo: () => ({ isPending: false, mutate: vi.fn() }),
  useAdminDefaultLang: () => ({ data: { defaultLang: "en" }, isLoading: false }),
  useSetAdminDefaultLang: () => ({ isPending: false, mutate: setLang }),
  useUpdateTenantTheme: () => ({ isPending: false, mutate: vi.fn() }), // the theme section shares the tab
}));
const success = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { success: (m: string) => success(m), error: vi.fn() } }));

const { LANGS } = await import("../i18n");
const { TenantBrandingTab } = await import("./TenantBrandingTab");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(TenantBrandingTab))); });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  update.mockClear(); setLang.mockClear(); success.mockClear();
});

const q = <E extends HTMLElement = HTMLElement>(id: string) => document.body.querySelector<E>(`[data-testid="${id}"]`);
const type = (el: HTMLInputElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
};

describe("shows the parts of TenantBrandingTab", () => {
  it("each part of the tab is a named section", () => {
    const headings = Array.from(document.querySelectorAll("section[aria-labelledby]"))
      .map((s) => document.getElementById(s.getAttribute("aria-labelledby")!)!.textContent);
    expect(q("tenant-name-input"), "the workspace name is set on the General tab, not here").toBeNull();
    expect(headings).toEqual(["accent.label", "tenantBranding.defaultLang", "tenantBranding.theme", "tenantBranding.logo"]);
  });
});

describe("saves single-gesture TenantBrandingTab controls at once without a success toast", () => {
  it("offers every language and a way back to none in the mail-language select", () => {
    const choose = (id: string) => {
      act(() => { q("tenant-default-lang")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      expect(document.querySelectorAll("[role=option]")).toHaveLength(LANGS.length + 1);
      act(() => { q(id)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    };
    choose("tenant-default-lang-ja");
    expect(setLang).toHaveBeenLastCalledWith("ja", expect.anything());
    choose("tenant-default-lang-");
    expect(setLang).toHaveBeenLastCalledWith(null, expect.anything());
    expect(success).not.toHaveBeenCalled();
  });
});
