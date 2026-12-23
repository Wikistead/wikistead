// @vitest-environment happy-dom
// After a seat change is cancelled or confirmed, `value` resets immediately while `debouncedValue` lags
// behind. No loading indicator is shown in that window, since no preview request will be sent.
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
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));

type Amounts = {
  quantity: number; previousQuantity: number; activeMemberCount: number; trial: boolean;
  immediateAmount: number; currency: string; newRecurringAmount: number; interval: "month" | "year";
};
type Opts = { onSuccess?: (r: Amounts | undefined) => void; onError?: (e: unknown) => void };
type Call = { quantity: number; opts: Opts };

let previewCalls: Call[];
const previewMutate = vi.fn((arg: { quantity: number }, opts: Opts) => { previewCalls.push({ quantity: arg.quantity, opts }); });
let confirmCalls: Opts[];
const confirmMutate = vi.fn((_arg: { quantity: number }, opts: Opts) => { confirmCalls.push(opts); });

vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useBillingStatus: () => ({ isLoading: false, data: { plan: "pro", billingEnabled: true, checkout: null } }),
  useBillingUsage: () => ({
    data: { resources: [], storage: { used: 0, allowance: null }, openDocuments: null, seats: { billableMemberCount: 3, seatQuantity: 5 } },
  }),
  useEntitlements: () => ({ data: { branding: true } }),
  useCheckout: () => ({ isPending: false, mutate: vi.fn() }),
  usePortal: () => ({ isPending: false, mutate: vi.fn() }),
  useCustomDomains: () => ({ data: [] }),
  useSeatsPreview: () => ({ isPending: false, mutate: previewMutate }),
  useChangeSeats: () => ({ isPending: false, mutate: confirmMutate }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }),
}));

const { AdminBillingTab, SEATS_PREVIEW_DEBOUNCE_MS } = await import("./AdminBillingTab");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => { previewCalls = []; confirmCalls = []; previewMutate.mockClear(); confirmMutate.mockClear(); vi.useFakeTimers(); });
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

const amountsFor = (quantity: number): Amounts => ({
  quantity, previousQuantity: 5, activeMemberCount: 3, trial: false,
  immediateAmount: quantity > 5 ? 1500 : 0, currency: "usd", newRecurringAmount: quantity * 1000, interval: "month",
});

const loadingIndicator = () => host.querySelector('[data-testid="billing-seats-change-loading"]');

describe("seat change preview after cancel or confirm", () => {
  it("shows no loading indicator after Cancel", () => {
    render();
    typeQuantity(8);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    expect(previewCalls).toHaveLength(1);
    act(() => previewCalls[0]!.opts.onSuccess?.(amountsFor(8)));

    const cancelButton = host.querySelector('[data-testid="billing-seats-change-cancel"]') as HTMLButtonElement;
    act(() => cancelButton.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    // `value` is back to 5 while `debouncedValue` is still 8 for one more debounce window.
    expect(loadingIndicator(), "no loading indicator").toBeNull();
    advance(SEATS_PREVIEW_DEBOUNCE_MS - 1);
    expect(loadingIndicator(), "no loading indicator during the debounce window").toBeNull();
    expect(previewCalls, "cancel sends no request").toHaveLength(1);
  });

  it("shows no loading indicator after a confirmed change", () => {
    render();
    typeQuantity(8);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    expect(previewCalls).toHaveLength(1);
    act(() => previewCalls[0]!.opts.onSuccess?.(amountsFor(8)));

    const confirmButton = host.querySelector('[data-testid="billing-seats-change-confirm"]') as HTMLButtonElement;
    act(() => confirmButton.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(confirmCalls).toHaveLength(1);
    act(() => confirmCalls[0]!.onSuccess?.(undefined));

    expect(loadingIndicator(), "no loading indicator").toBeNull();
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    expect(loadingIndicator()).toBeNull();
    expect(previewCalls, "confirm sends no extra preview").toHaveLength(1);
  });

  it("comparing value with debouncedValue alone would report pending after Cancel", () => {
    const naivePending = (value: number, debouncedValue: number) => value !== debouncedValue;
    const currentSeatQuantity = 5;
    const valueAfterCancel = currentSeatQuantity; // cancelChange() resets quantity to null
    const staleDebouncedValue = 8; // typed before Cancel and not yet settled
    expect(naivePending(valueAfterCancel, staleDebouncedValue), "naive check reports pending").toBe(true);
  });
});
