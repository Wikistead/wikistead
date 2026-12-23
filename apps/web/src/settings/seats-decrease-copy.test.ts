// @vitest-environment happy-dom
// A seat decrease preview says when it takes effect and that the difference is credited to the next
// invoice (Stripe nets a credit, so nothing is refunded). Cases type into the quantity input and let the
// preview debounce elapse.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
const lang = "en";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string | string[], v?: Record<string, unknown>) => {
      const key = Array.isArray(k) ? (k.find((c) => copy(c) != null) ?? k[k.length - 1]!) : k;
      return (copy(key) ?? key).replace(/\{\{(\w+)\}\}/g, (_m, n) => String(v?.[n] ?? ""));
    },
    i18n: { language: lang },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));

type Amounts = {
  quantity: number; previousQuantity: number; activeMemberCount: number; trial: boolean;
  immediateAmount: number; currency: string; newRecurringAmount: number; interval: "month" | "year";
};
let previewAmounts: Amounts | null = null;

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
  useSeatsPreview: () => ({
    isPending: false,
    mutate: (_arg: unknown, opts: { onSuccess?: (r: unknown) => void; onError?: (e: unknown) => void }) => opts.onSuccess?.(previewAmounts),
  }),
  useChangeSeats: () => ({ isPending: false, mutate: vi.fn() }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }),
}));

const { AdminBillingTab, SEATS_PREVIEW_DEBOUNCE_MS } = await import("./AdminBillingTab");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => { vi.useFakeTimers(); });

function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(AdminBillingTab)); });
  return host;
}

// Types the target quantity into the seats input and lets the debounce elapse.
function previewQuantity(quantity: number) {
  const input = host.querySelector('[data-testid="billing-seats-change-input"]') as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(input, String(quantity)); input.dispatchEvent(new Event("input", { bubbles: true })); });
  act(() => { vi.advanceTimersByTime(SEATS_PREVIEW_DEBOUNCE_MS); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
});

const NOTE_TESTID = '[data-testid="billing-seats-change-decrease-note"]';
const decreaseNoteCopy = copy("billing.seatsChangeDecreaseNote");

describe("a decrease says when it takes effect and that it is a credit, not a refund", () => {
  it("a non-trial decrease shows the credit note", () => {
    previewAmounts = { quantity: 3, previousQuantity: 5, activeMemberCount: 3, trial: false, immediateAmount: 0, currency: "usd", newRecurringAmount: 3000, interval: "month" };
    render();
    previewQuantity(previewAmounts.quantity);
    const note = host.querySelector(NOTE_TESTID);
    expect(note, "the decrease note renders").toBeTruthy();
    expect(decreaseNoteCopy, "the copy key resolves").toBeTruthy();
    expect(note!.textContent).toBe(decreaseNoteCopy);
  });

  it("a non-trial increase shows no decrease note", () => {
    previewAmounts = { quantity: 8, previousQuantity: 5, activeMemberCount: 3, trial: false, immediateAmount: 1500, currency: "usd", newRecurringAmount: 8000, interval: "month" };
    render();
    previewQuantity(previewAmounts.quantity);
    expect(host.querySelector(NOTE_TESTID)).toBeNull();
  });

  it("a trial decrease shows the trial note instead of the credit note", () => {
    previewAmounts = { quantity: 2, previousQuantity: 5, activeMemberCount: 2, trial: true, immediateAmount: 0, currency: "usd", newRecurringAmount: 2000, interval: "month" };
    render();
    previewQuantity(previewAmounts.quantity);
    expect(host.querySelector(NOTE_TESTID), "no credit note during a trial").toBeNull();
    expect(host.querySelector('[data-testid="billing-seats-change-amounts"]')?.textContent).toContain(copy("billing.seatsChangeTrialNote"));
  });
});
