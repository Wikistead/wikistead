// The billing screen shows the yearly button and trial note only when `status.checkout` offers them,
// and each upgrade button requests its own interval.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.days !== undefined ? `${k}:${o.days}` : k), i18n: { language: "en" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

type Status = { plan: string; billingEnabled: boolean; checkout?: { intervals: Array<"month" | "year">; trialDays: number | null } | null };
let status: Status;
const mutate = vi.fn();
vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }), // the AI usage row
  useAdminSurfaces: () => ({ data: ["billing"] }), // the billing surface is on
  useBillingStatus: () => ({ data: status, isLoading: false }),
  useBillingUsage: () => ({ data: { resources: [], storage: undefined } }),
  useEntitlements: () => ({ data: { selfHosted: false } }),
  useCheckout: () => ({ mutate, isPending: false }),
  usePortal: () => ({ mutate: () => {}, isPending: false }),
  useCustomDomains: () => ({ data: [] }),
  // SeatsChangeForm's hooks. No test here changes seats.
  useSeatsPreview: () => ({ mutate: () => {}, isPending: false }),
  useChangeSeats: () => ({ mutate: () => {}, isPending: false }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }), // the voucher form
}));

const { AdminBillingTab } = await import("./AdminBillingTab");

function draw() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { createRoot(host).render(createElement(AdminBillingTab)); });
  return host;
}
const q = (h: HTMLElement, id: string) => h.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
beforeEach(() => { mutate.mockReset(); document.body.innerHTML = ""; });

describe("Billing checkout options", () => {
  it("shows the yearly button and trial note when both are offered", () => {
    status = { plan: "free", billingEnabled: true, checkout: { intervals: ["month", "year"], trialDays: 14 } };
    const h = draw();
    expect(q(h, "billing-upgrade")).not.toBeNull();
    expect(q(h, "billing-upgrade-yearly")).not.toBeNull();
    expect(q(h, "billing-trial-note")?.textContent).toBe("billing.trialNote:14");
  });

  it("shows the trial length sent by the server", () => {
    for (const days of [7, 21, 30]) {
      status = { plan: "free", billingEnabled: true, checkout: { intervals: ["month"], trialDays: days } };
      document.body.innerHTML = "";
      expect(q(draw(), "billing-trial-note")?.textContent).toBe(`billing.trialNote:${days}`);
    }
  });

  it("requests the interval each button names", () => {
    status = { plan: "free", billingEnabled: true, checkout: { intervals: ["month", "year"], trialDays: null } };
    const h = draw();
    act(() => { q(h, "billing-upgrade")!.click(); });
    act(() => { q(h, "billing-upgrade-yearly")!.click(); });
    expect(mutate.mock.calls.map((c) => c[0])).toEqual([{ plan: "pro", interval: "month" }, { plan: "pro", interval: "year" }]);
  });

  it("hides the yearly button when no yearly price is offered", () => {
    status = { plan: "free", billingEnabled: true, checkout: { intervals: ["month"], trialDays: null } };
    const h = draw();
    expect(q(h, "billing-upgrade")).not.toBeNull();
    expect(q(h, "billing-upgrade-yearly")).toBeNull();
  });

  it("hides the trial note when no trial is offered", () => {
    status = { plan: "free", billingEnabled: true, checkout: { intervals: ["month", "year"], trialDays: null } };
    const h = draw();
    expect(q(h, "billing-trial-note")).toBeNull();
    expect(q(h, "billing-upgrade-yearly")).not.toBeNull();
  });

  it("shows only the monthly upgrade when checkout is missing", () => {
    for (const checkout of [undefined, null]) {
      status = { plan: "free", billingEnabled: true, checkout };
      document.body.innerHTML = "";
      const h = draw();
      expect(q(h, "billing-upgrade")).not.toBeNull();
      expect(q(h, "billing-upgrade-yearly")).toBeNull();
      expect(q(h, "billing-trial-note")).toBeNull();
    }
  });

  it("offers no upgrade, yearly button or trial on Pro", () => {
    status = { plan: "pro", billingEnabled: true, checkout: { intervals: ["month", "year"], trialDays: 14 } };
    const h = draw();
    expect(q(h, "billing-upgrade")).toBeNull();
    expect(q(h, "billing-upgrade-yearly")).toBeNull();
    expect(q(h, "billing-trial-note")).toBeNull();
  });
});
