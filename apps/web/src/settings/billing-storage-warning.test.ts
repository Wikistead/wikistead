// The storage 90% warning renders only for a real storage allowance at or above the threshold.
// storage.allowance stays null until STORAGE_QUOTA_ENFORCING is turned on.
// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

let usage: { resources: unknown[]; storage: { used: number; allowance: number | null } | undefined };
vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }), // the AI usage row
  useAdminSurfaces: () => ({ data: ["billing"] }), // the billing surface is on
  useBillingStatus: () => ({ data: { plan: "pro" } }),
  useBillingUsage: () => ({ data: usage }),
  useEntitlements: () => ({ data: { selfHosted: false } }),
  useCheckout: () => ({ mutate: () => {} }),
  usePortal: () => ({ mutate: () => {} }),
  useCustomDomains: () => ({ data: [] }),
  // `plan: "pro"` renders SeatsChangeForm, which calls hooks before returning early on null seats.
  useSeatsPreview: () => ({ mutate: () => {}, isPending: false }),
  useChangeSeats: () => ({ mutate: () => {}, isPending: false }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }), // the voucher form
}));

const { AdminBillingTab } = await import("./AdminBillingTab");
const AI = { resource: "ai_tokens", used: 999999, allowance: 0 };

function draw() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { createRoot(host).render(createElement(AdminBillingTab)); });
  return host;
}
const warned = () => draw().querySelector('[data-testid="billing-storage-warning"]') !== null;

describe("Storage 90% warning", () => {
  it("is hidden while storage is only counted", () => {
    usage = { resources: [AI], storage: { used: 9_500_000_000, allowance: null } };
    expect(warned()).toBe(false);
  });
  it("shows once usage passes 90% of a real allowance", () => {
    usage = { resources: [AI], storage: { used: 4_800_000_000, allowance: 5_000_000_000 } };
    expect(warned()).toBe(true);
  });
  it("hides again below 90%", () => {
    usage = { resources: [AI], storage: { used: 1_000_000_000, allowance: 5_000_000_000 } };
    expect(warned()).toBe(false);
  });
  it("is never shown for the AI token entry", () => {
    usage = { resources: [AI], storage: undefined };
    const host = draw();
    expect(host.querySelector('[data-testid="billing-storage-warning"]')).toBeNull();
    expect(host.querySelector('[data-testid="billing-storage"]')).toBeNull();
  });
});
