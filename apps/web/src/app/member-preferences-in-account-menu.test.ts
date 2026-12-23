// @vitest-environment happy-dom
// Members set language and theme in the account menu at every width, while guest and signed-out shells keep
// header toggles. The shells are rendered.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
let isMobile = false;
vi.mock("./PageControls", () => ({ useMediaQuery: () => isMobile }));
vi.mock("./product-name", () => ({ useDocumentTitle: () => {} }));
vi.mock("./BrandLockup", () => ({ TenantBrand: () => createElement("span", { "data-testid": "brand" }) }));
vi.mock("./EditorOnboarding", () => ({ FirstRunOnboarding: () => null }));
vi.mock("./ScimPendingBanner", () => ({ ScimPendingBanner: () => null }));
vi.mock("./WorkspaceRemovalBanner", () => ({ WorkspaceRemovalBanner: () => null })); // covered by settings/workspace-removal-ui.test.ts
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: undefined }) }));
vi.mock("../data/apiClient", () => ({ assetUrl: (s: string) => s }));
vi.mock("./ThemeToggle", () => ({ ThemeToggle: () => createElement("span", { "data-testid": "theme-toggle" }) }));
vi.mock("./LanguageToggle", () => ({ LanguageToggle: () => createElement("span", { "data-testid": "language-toggle" }) }));
vi.mock("./UserMenu", () => ({ UserMenu: () => createElement("span", { "data-testid": "user-menu" }) }));
vi.mock("../notifications/NotificationBell", () => ({ NotificationBell: () => createElement("span", { "data-testid": "notification-bell" }) }));
const { AppShell } = await import("./AppShell");

function header(props: { onLogout?: () => void }): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(MemoryRouter, null, createElement(AppShell, { ...props, children: createElement("p") })));
  });
  const h = host.querySelector("header")!.cloneNode(true) as HTMLElement;
  act(() => root.unmount());
  host.remove();
  return h;
}

beforeEach(() => { isMobile = false; });

describe("keeps language and theme in the member account menu at every width", () => {
  for (const width of ["desktop", "phone"] as const) {
    it(`has no language/theme toggles in a member header (${width})`, () => {
      isMobile = width === "phone";
      const h = header({ onLogout: () => {} });
      expect(h.querySelector('[data-testid="user-menu"]'), "the account menu is there").not.toBeNull();
      expect(h.querySelector('[data-testid="theme-toggle"]')).toBeNull();
      expect(h.querySelector('[data-testid="language-toggle"]')).toBeNull();
    });
  }

  it("keeps both toggles in a guest or signed-out header", () => {
    const h = header({});
    expect(h.querySelector('[data-testid="user-menu"]')).toBeNull();
    expect(h.querySelector('[data-testid="theme-toggle"]')).not.toBeNull();
    expect(h.querySelector('[data-testid="language-toggle"]')).not.toBeNull();
  });

  it("sizes the header with --header-h", () => {
    const h = header({ onLogout: () => {} });
    expect(h.className).toContain("h-[var(--header-h)]");
  });
});
