// @vitest-environment happy-dom
// Billing page copy: the seat line follows the resolved cap (a null seat quantity on Free or Business is
// not "unknown"), and storage shows the plan limit when there is one, never the rollout state.
import { describe, it, expect, vi } from "vitest";
import { createElement, act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { SeatsUsage } from "../data/queries";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("../ui/toast", () => ({ notify: {} }));

let usage: { resources: unknown[]; storage: Record<string, unknown> | undefined };
vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useBillingStatus: () => ({ data: { plan: "free" } }),
  useBillingUsage: () => ({ data: usage }),
  useEntitlements: () => ({ data: { selfHosted: false } }),
  useCheckout: () => ({ mutate: () => {} }),
  usePortal: () => ({ mutate: () => {} }),
  useCustomDomains: () => ({ data: [] }),
  useSeatsPreview: () => ({ mutate: () => {}, isPending: false }),
  useChangeSeats: () => ({ mutate: () => {}, isPending: false }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }), // the voucher form
}));

const { AdminBillingTab, SeatsSection } = await import("./AdminBillingTab");

function mount(el: ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { createRoot(host).render(el); });
  return host;
}
const seats = (data: SeatsUsage) => mount(createElement(SeatsSection, { data }));
const text = (h: HTMLElement, id: string) => h.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;

describe("seats follow the resolved cap, not the raw seat_quantity column", () => {
  it("Free with no subscription quantity shows '1 of 1 seats', never 'unknown'", () => {
    const h = seats({ billableMemberCount: 1, seatQuantity: null, seatLimit: 1, seatLimitSource: "plan" });
    expect(text(h, "billing-seats-count")).toContain("billing.seatsOfLimit");
    expect(text(h, "billing-seats-count")).toContain('"used":1,"allowance":1');
    expect(h.querySelector('[data-testid="billing-seats-unknown"]')).toBeNull();
  });
  it("shows Business (unlimited) as the member count with 'no limit', never 'unknown'", () => {
    const h = seats({ billableMemberCount: 12, seatQuantity: null, seatLimit: null, seatLimitSource: "unlimited" });
    expect(text(h, "billing-seats-count")).toContain("billing.seatsUnlimited");
    expect(text(h, "billing-seats-count")).toContain('"used":12');
    expect(h.querySelector('[data-testid="billing-seats-unknown"]')).toBeNull();
  });
  it("shows used of the purchased seats for Pro (purchased quantity)", () => {
    const h = seats({ billableMemberCount: 3, seatQuantity: 5, seatLimit: 5, seatLimitSource: "subscription" });
    expect(text(h, "billing-seats-count")).toContain('"used":3,"allowance":5');
  });
  it("only a failed member count reads as could-not-load", () => {
    const h = seats({ billableMemberCount: null, seatQuantity: null, seatLimit: 1, seatLimitSource: "plan" });
    expect(h.querySelector('[data-testid="billing-seats-unknown"]')).toBeTruthy();
    expect(h.querySelector('[data-testid="billing-seats-count"]')).toBeNull();
  });
});

describe("storage shows used / limit when a limit exists, used alone otherwise", () => {
  const storageText = () => text(mount(createElement(AdminBillingTab)), "billing-storage-used") ?? "";
  it("a plan limit shows even while enforcement is off (allowance null)", () => {
    usage = { resources: [], storage: { used: 2_000_000, allowance: null, limit: 1_000_000_000 } };
    expect(storageText()).toContain("billing.usedOf");
    expect(storageText()).toContain("1.0 GB");
  });
  it("shows only the used count with no limit (self-host) and no rollout-state wording", () => {
    usage = { resources: [], storage: { used: 2_000_000, allowance: null, limit: null } };
    expect(storageText()).toContain("billing.storageUsedOnly");
    expect(storageText()).not.toContain("Measuring");
  });
});
