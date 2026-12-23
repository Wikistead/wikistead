// @vitest-environment happy-dom
// Adding a seat during a trial shows the trial note instead of a "$0.00" immediate-charge line.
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
const bareImmediateCharge = copy("billing.seatsChangeImmediateCharge").replace("{{amount}}", "$0.00");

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
    mutate: (_arg: unknown, opts: { onSuccess?: (r: unknown) => void }) => opts.onSuccess?.(previewAmounts),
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

describe("seat increase during a trial", () => {
  it("shows the trial note and not the immediate-charge line", () => {
    previewAmounts = { quantity: 8, previousQuantity: 5, activeMemberCount: 3, trial: true, immediateAmount: 0, currency: "usd", newRecurringAmount: 4000, interval: "month" };
    render();
    previewQuantity(previewAmounts.quantity);

    const panel = host.querySelector('[data-testid="billing-seats-change-amounts"]')!;
    expect(panel.textContent).toContain(copy("billing.seatsChangeTrialNote"));
    expect(panel.textContent, "no $0.00 charge line").not.toContain(bareImmediateCharge);
    expect(host.querySelector('[data-testid="billing-seats-change-decrease-note"]'), "no decrease note on an increase").toBeNull();
  });
});
