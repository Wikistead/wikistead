// @vitest-environment happy-dom
// The pending-removal banner shows administrators the review text and others the contact text, both with
// a link to the recovery docs.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

let isAdmin = false;
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({ usePendingRemovalNotice: () => ({ data: true }), useBranding: () => ({ data: undefined }) }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ isAdmin }) }));

const { ScimPendingBanner, RECOVERY_GUIDE_URL } = await import("./ScimPendingBanner");

let root: Root | null = null;
let host: HTMLDivElement | null = null;
function render(): HTMLDivElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host!); root.render(createElement(ScimPendingBanner)); });
  return host;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); sessionStorage.clear(); });

describe("pending-removal banner text by role", () => {
  it("shows the admin text to an administrator", () => {
    isAdmin = true;
    const text = render().querySelector('[data-testid="scim-pending-banner"]')!.textContent ?? "";
    expect(text).toContain("members.pendingBannerBodyAdmin");
    expect(text).not.toContain("members.pendingBannerBodyMember");
  });

  it("shows the contact text to a member", () => {
    isAdmin = false;
    const text = render().querySelector('[data-testid="scim-pending-banner"]')!.textContent ?? "";
    expect(text).toContain("members.pendingBannerBodyMember");
    expect(text).not.toContain("members.pendingBannerBodyAdmin");
  });

  it("links the recovery docs in both", () => {
    for (const admin of [true, false]) {
      isAdmin = admin;
      const el = render();
      const a = el.querySelector<HTMLAnchorElement>('[data-testid="scim-pending-banner-guide"]');
      expect(a, `admin=${admin}: the guide link renders`).not.toBeNull();
      expect(a!.getAttribute("href")).toBe(RECOVERY_GUIDE_URL);
      expect(RECOVERY_GUIDE_URL).toMatch(/^https:\/\/docs\.wikistead\.com\//);
      act(() => root?.unmount()); host?.remove(); root = null;
    }
  });
});
