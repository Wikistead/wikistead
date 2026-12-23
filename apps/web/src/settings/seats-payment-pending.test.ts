// @vitest-environment happy-dom
// Seat increases use `pending_if_incomplete`, so a payment needing 3D Secure stays pending. The screen
// says the count has not changed yet and links the hosted invoice. A 409 `subscription_exists` points
// to Manage billing instead of a generic failure.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string | string[], v?: Record<string, unknown>) => {
      const key = Array.isArray(k) ? k[0]! : k;
      return v ? `${key}:${JSON.stringify(v)}` : key;
    },
    i18n: { language: "en" },
  }),
}));
const notify = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("../ui/toast", () => ({ notify }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));

type Amounts = {
  quantity: number; previousQuantity: number; activeMemberCount: number; trial: boolean;
  immediateAmount: number; currency: string; newRecurringAmount: number; interval: "month" | "year";
  payment?: { status: "requires_action" | "requires_payment_method"; hostedInvoiceUrl: string | null; amountDue: number };
};
type Opts = { onSuccess?: (r: Amounts | undefined) => void; onError?: (e: unknown) => void };
type Call = { quantity: number; opts: Opts };

const billingPlan = vi.hoisted(() => ({ current: "pro" }));
let previewCalls: Call[];
const previewMutate = vi.fn((arg: { quantity: number }, opts: Opts) => { previewCalls.push({ quantity: arg.quantity, opts }); });
let confirmCalls: Opts[];
let checkoutCalls: Opts[];
const checkoutMutate = vi.fn((_arg: unknown, opts: Opts) => { checkoutCalls.push(opts); });
const confirmMutate = vi.fn((_arg: { quantity: number }, opts: Opts) => { confirmCalls.push(opts); });

vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useBillingStatus: () => ({ isLoading: false, data: { plan: billingPlan.current, billingEnabled: true, checkout: null } }),
  useBillingUsage: () => ({
    data: { resources: [], storage: { used: 0, allowance: null }, openDocuments: null, seats: { billableMemberCount: 3, seatQuantity: 5 } },
  }),
  useEntitlements: () => ({ data: { branding: true } }),
  useCheckout: () => ({ isPending: false, mutate: checkoutMutate }),
  usePortal: () => ({ isPending: false, mutate: vi.fn() }),
  useCustomDomains: () => ({ data: [] }),
  useSeatsPreview: () => ({ isPending: false, mutate: previewMutate }),
  useChangeSeats: () => ({ isPending: false, mutate: confirmMutate }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }),
}));

const { AdminBillingTab, SEATS_PREVIEW_DEBOUNCE_MS } = await import("./AdminBillingTab");
const { ApiError } = await import("../data/apiClient");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => { previewCalls = []; confirmCalls = []; checkoutCalls = []; billingPlan.current = "pro"; notify.success.mockClear(); notify.error.mockClear(); vi.useFakeTimers(); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); vi.useRealTimers(); });

function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(AdminBillingTab)); });
  return host;
}

function typeQuantity(quantity: number) {
  const input = host.querySelector('[data-testid="billing-seats-change-input"]') as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(input, String(quantity)); input.dispatchEvent(new Event("input", { bubbles: true })); });
}

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

const amountsFor = (quantity: number, payment?: Amounts["payment"]): Amounts => ({
  quantity, previousQuantity: 5, activeMemberCount: 3, trial: false,
  immediateAmount: 0, currency: "usd", newRecurringAmount: quantity * 1000, interval: "month", ...(payment ? { payment } : {}),
});

function confirmEight(answer: Amounts) {
  typeQuantity(8);
  advance(SEATS_PREVIEW_DEBOUNCE_MS);
  act(() => previewCalls[0]!.opts.onSuccess?.(amountsFor(8)));
  const confirmButton = host.querySelector('[data-testid="billing-seats-change-confirm"]') as HTMLButtonElement;
  act(() => confirmButton.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  act(() => confirmCalls[0]!.onSuccess?.(answer));
}
const band = () => host.querySelector('[data-testid="billing-seats-payment-pending"]');

describe("pending seat payment", () => {
  it("asks to confirm a 3D Secure payment and links the invoice", () => {
    render();
    confirmEight(amountsFor(8, { status: "requires_action", hostedInvoiceUrl: "https://invoice.stripe.test/i/1", amountDue: 1000 }));
    expect(band()?.textContent).toContain("billing.seatsPaymentActionTitle");
    expect(band()?.textContent).toContain("billing.seatsPaymentAction");
    const link = host.querySelector('[data-testid="billing-seats-open-invoice"]') as HTMLAnchorElement;
    expect([link.href, link.target, link.rel]).toEqual(["https://invoice.stripe.test/i/1", "_blank", "noopener noreferrer"]);
    expect(notify.success, "no updated toast while pending").not.toHaveBeenCalled();
  });

  it("shows the decline message with the invoice link", () => {
    render();
    confirmEight(amountsFor(8, { status: "requires_payment_method", hostedInvoiceUrl: "https://invoice.stripe.test/i/2", amountDue: 1000 }));
    expect(band()?.textContent).toContain("billing.seatsPaymentFailedTitle");
    expect(host.querySelector('[data-testid="billing-seats-open-invoice"]')).not.toBeNull();
  });

  it("shows the updated toast for a paid change", () => {
    render();
    confirmEight(amountsFor(8));
    expect(notify.success).toHaveBeenCalledWith("billing.seatsChangeSuccess");
    expect(band()).toBeNull();
  });
});

describe("existing subscription refusal", () => {
  it("points to Manage billing on 409 subscription_exists", () => {
    billingPlan.current = "free";
    render();
    const upgrade = host.querySelector('[data-testid="billing-upgrade"]') as HTMLButtonElement;
    act(() => upgrade.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const err = new ApiError(409, "/billing/checkout", "this workspace already has a subscription");
    err.code = "subscription_exists";
    act(() => checkoutCalls[0]!.onError?.(err));
    expect(host.querySelector('[data-testid="billing-subscription-exists"]')?.textContent).toContain("billing.subscriptionExists");
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("shows the generic toast for other checkout failures", () => {
    billingPlan.current = "free";
    render();
    const upgrade = host.querySelector('[data-testid="billing-upgrade"]') as HTMLButtonElement;
    act(() => upgrade.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => checkoutCalls[0]!.onError?.(new ApiError(500, "/billing/checkout", "boom")));
    expect(notify.error).toHaveBeenCalledWith("toast.actionFailed");
    expect(host.querySelector('[data-testid="billing-subscription-exists"]')).toBeNull();
  });
});
