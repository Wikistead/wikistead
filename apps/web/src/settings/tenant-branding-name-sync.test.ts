// @vitest-environment happy-dom
// The General tab's workspace name field, under the same rule as account-name-sync.test.ts. The seed
// effect is keyed on `branding.data?.displayName`, so a refetch with the same value does not re-run it;
// a changed stored value must not overwrite text typed after it.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
// The save bar and leave guard read the router.
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

vi.mock("../session/SessionProvider", () => ({
  useSession: () => ({ isAdmin: true }),
}));

let displayName: string | null = "Acme";

vi.mock("../data/queries", () => ({
  useBranding: () => ({
    data: { productName: "Wikistead", displayName, accentKey: null, logoUrl: null },
    isError: false,
    refetch: vi.fn(),
  }),
  useEntitlements: () => ({ data: { branding: true }, isError: false }),
  useUpdateTenantBranding: () => ({ isPending: false, mutate: vi.fn() }),
  useUploadTenantLogo: () => ({ isPending: false, mutate: vi.fn() }),
  useRemoveTenantLogo: () => ({ isPending: false, mutate: vi.fn() }),
  useAdminDefaultLang: () => ({ data: { defaultLang: "en" }, isLoading: false }),
  useSetAdminDefaultLang: () => ({ isPending: false, mutate: vi.fn() }),
  useUpdateTenantTheme: () => ({ isPending: false, mutate: vi.fn() }), // the theme section shares the tab
}));

vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { WorkspaceNameSection: TenantBrandingTab } = await import("./WorkspaceNameSection"); // the name lives on General

let host: HTMLDivElement;
let root: Root;

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  displayName = "Acme";
});

describe("the tenant display-name field syncs without clobbering an unsaved edit", () => {
  it("does not overwrite text typed after the stored value changed underneath it", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(TenantBrandingTab))); });

    const input = host.querySelector('[data-testid="tenant-name-input"]') as HTMLInputElement;
    expect(input.value, "seeds from the server value on first load").toBe("Acme");

    act(() => { typeInto(input, "Acme Labs Inc"); });
    expect(input.value).toBe("Acme Labs Inc");

    // The stored value changes to "Acme Labs" elsewhere while the field is still being edited.
    displayName = "Acme Labs";
    await act(async () => { root.render(createElement(MemoryRouter, null, createElement(TenantBrandingTab))); });

    expect(input.value, "an edit made since the last sync must not be clobbered by the new stored value").toBe("Acme Labs Inc");
  });

  it("still syncs a stored value that changed while the field was left untouched", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(TenantBrandingTab))); });

    const input = host.querySelector('[data-testid="tenant-name-input"]') as HTMLInputElement;
    expect(input.value).toBe("Acme");

    displayName = "Umbrella";
    await act(async () => { root.render(createElement(MemoryRouter, null, createElement(TenantBrandingTab))); });

    expect(input.value, "no unsaved edit pending, so a remote change must still apply").toBe("Umbrella");
  });
});
