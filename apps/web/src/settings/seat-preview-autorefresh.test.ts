// @vitest-environment happy-dom
// The seat preview refreshes once the quantity input settles: keystrokes are debounced, stale replies
// are dropped, an old total is never shown as current, and an unchanged quantity sends no request.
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

// Records each call and leaves it pending, so tests can resolve requests out of order.
let calls: Call[];
const mutate = vi.fn((arg: { quantity: number }, opts: Opts) => { calls.push({ quantity: arg.quantity, opts }); });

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
  useSeatsPreview: () => ({ isPending: false, mutate }),
  useChangeSeats: () => ({ isPending: false, mutate: vi.fn() }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }),
}));

const { AdminBillingTab, SEATS_PREVIEW_DEBOUNCE_MS, shouldPreviewSeatChange } = await import("./AdminBillingTab");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => { calls = []; mutate.mockClear(); vi.useFakeTimers(); });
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

const amountsPanel = () => host.querySelector('[data-testid="billing-seats-change-amounts"]');
const loadingIndicator = () => host.querySelector('[data-testid="billing-seats-change-loading"]');

describe("Seat preview auto-refresh", () => {
  it("has no separate preview button", () => {
    render();
    expect(host.querySelector('[data-testid="billing-seats-change-preview"]'), "no preview button").toBeNull();
  });

  it("sends one request for the final value after a burst of keystrokes", () => {
    render();
    typeQuantity(6);
    advance(50);
    typeQuantity(7);
    advance(50);
    typeQuantity(8);
    expect(calls, "no request while typing").toHaveLength(0);
    advance(SEATS_PREVIEW_DEBOUNCE_MS - 1);
    expect(calls, "no request before the debounce ends").toHaveLength(0);
    advance(1);
    expect(calls, "one request").toHaveLength(1);
    expect(calls[0]!.quantity).toBe(8);
  });

  it("drops a late reply for an earlier quantity", () => {
    render();
    typeQuantity(6);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    expect(calls).toHaveLength(1);

    typeQuantity(9);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    expect(calls, "second request sent").toHaveLength(2);

    // Resolve out of order: 9 first, then the stale 6.
    act(() => calls[1]!.opts.onSuccess?.(amountsFor(9)));
    expect(amountsPanel()?.textContent, "newer reply shown").toContain("$90.00");

    act(() => calls[0]!.opts.onSuccess?.(amountsFor(6)));
    expect(amountsPanel()?.textContent, "stale reply ignored").toContain("$90.00");
  });

  it("hides the previous total while a new preview loads", () => {
    render();
    typeQuantity(6);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    act(() => calls[0]!.opts.onSuccess?.(amountsFor(6)));
    expect(amountsPanel()?.textContent, "sanity: the first preview rendered").toContain("$60.00");

    typeQuantity(9);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    expect(calls).toHaveLength(2);
    expect(amountsPanel(), "old total hidden while loading").toBeNull();
    expect(loadingIndicator(), "loading indicator shown").toBeTruthy();

    act(() => calls[1]!.opts.onSuccess?.(amountsFor(9)));
    expect(amountsPanel()?.textContent).toContain("$90.00");
    expect(loadingIndicator()).toBeNull();
  });

  it("hides the previous total during the debounce wait", () => {
    render();
    typeQuantity(6);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    act(() => calls[0]!.opts.onSuccess?.(amountsFor(6)));
    expect(amountsPanel()?.textContent, "sanity: the first preview rendered").toContain("$60.00");

    typeQuantity(9);
    // Mid-debounce: the old total's Confirm button would post the new input value.
    advance(100);
    expect(calls, "no request yet").toHaveLength(1);
    expect(host.querySelector('[data-testid="billing-seats-change-input"]') && (host.querySelector('[data-testid="billing-seats-change-input"]') as HTMLInputElement).value, "input shows the new value").toBe("9");
    expect(amountsPanel(), "old total hidden").toBeNull();
    expect(loadingIndicator(), "loading indicator shown").toBeTruthy();

    advance(SEATS_PREVIEW_DEBOUNCE_MS - 100);
    expect(calls).toHaveLength(2);
    expect(amountsPanel()).toBeNull();
    act(() => calls[1]!.opts.onSuccess?.(amountsFor(9)));
    expect(amountsPanel()?.textContent).toContain("$90.00");
  });

  it("sends no request and clears the preview when the quantity is unchanged", () => {
    render();
    typeQuantity(6);
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    act(() => calls[0]!.opts.onSuccess?.(amountsFor(6)));
    expect(amountsPanel()).toBeTruthy();

    typeQuantity(5); // back to current.seatQuantity
    advance(SEATS_PREVIEW_DEBOUNCE_MS);
    expect(calls, "no new request").toHaveLength(1);
    expect(amountsPanel(), "preview cleared").toBeNull();
  });

  it("shouldPreviewSeatChange rejects unchanged, fractional and non-positive values", () => {
    expect(shouldPreviewSeatChange(5, 5)).toBe(false); // unchanged
    expect(shouldPreviewSeatChange(6, 5)).toBe(true); // a real change
    expect(shouldPreviewSeatChange(0, 5)).toBe(false); // not a seat count
    expect(shouldPreviewSeatChange(-1, 5)).toBe(false); // negative
    expect(shouldPreviewSeatChange(2.5, 5)).toBe(false); // not a whole seat
  });
});
