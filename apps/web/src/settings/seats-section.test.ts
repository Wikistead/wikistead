// @vitest-environment happy-dom
// The billing tab's seats section. The banner shows when members outnumber paid seats (suspended
// members still count), and never when either figure is unknown.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
}));
vi.mock("../data/queries", () => ({}));
vi.mock("../ui/toast", () => ({ notify: {} }));

const { SeatsSection } = await import("./AdminBillingTab");

function render(data: { billableMemberCount: number | null; seatQuantity: number | null } | null): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(SeatsSection, { data })); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}
const banner = (h: HTMLElement) => h.querySelector('[data-testid="billing-seats-below-active-warning"]');

describe("SeatsSection", () => {
  it("shows the count and no banner when members equal paid seats", () => {
    const { host, unmount } = render({ billableMemberCount: 5, seatQuantity: 5 });
    expect(host.querySelector('[data-testid="billing-seats-count"]')?.textContent).toContain('"used":5,"allowance":5');
    expect(banner(host)).toBeNull();
    unmount();
  });

  it("shows the banner when members exceed paid seats", () => {
    const { host, unmount } = render({ billableMemberCount: 6, seatQuantity: 5 });
    expect(banner(host), "billableMemberCount > seatQuantity").toBeTruthy();
    unmount();
  });

  it("shows an unknown seat quantity as unknown, with no banner", () => {
    const { host, unmount } = render({ billableMemberCount: 3, seatQuantity: null });
    expect(host.querySelector('[data-testid="billing-seats-unknown"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="billing-seats-count"]')).toBeNull();
    expect(banner(host)).toBeNull();
    unmount();
  });

  it("shows an unknown member count as unknown, with no banner", () => {
    const { host, unmount } = render({ billableMemberCount: null, seatQuantity: 5 });
    expect(host.querySelector('[data-testid="billing-seats-unknown"]')).toBeTruthy();
    expect(banner(host)).toBeNull();
    unmount();
  });

  it("renders nothing without billing", () => {
    const { host, unmount } = render(null);
    expect(host.innerHTML).toBe("");
    unmount();
  });
});
