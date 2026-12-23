// @vitest-environment happy-dom
// A `seat_floor` error body, mapped through the real `apiErrorFrom`, renders the seat floor banner with
// its numbers instead of the generic error toast.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { apiErrorFrom } from "../data/apiClient";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
let lang = "en";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // AdminBillingTab also passes arrays of fallback keys.
    t: (k: string | string[], v?: Record<string, unknown>) => {
      const key = Array.isArray(k) ? (k.find((c) => copy(c) != null) ?? k[k.length - 1]!) : k;
      return (copy(key) ?? key).replace(/\{\{(\w+)\}\}/g, (_m, n) => String(v?.[n] ?? ""));
    },
    i18n: { language: lang },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));

let previewError: unknown = null;
vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useBillingStatus: () => ({ isLoading: false, data: { plan: "pro", billingEnabled: true, checkout: null } }),
  useBillingUsage: () => ({
    data: { resources: [], storage: { used: 0, allowance: null }, openDocuments: null, seats: { billableMemberCount: 5, seatQuantity: 5 } },
  }),
  useEntitlements: () => ({ data: { branding: true } }),
  useCheckout: () => ({ isPending: false, mutate: vi.fn() }),
  usePortal: () => ({ isPending: false, mutate: vi.fn() }),
  useCustomDomains: () => ({ data: [] }),
  // Calls onError with the staged error, as a real 400 response would.
  useSeatsPreview: () => ({
    isPending: false,
    mutate: (_arg: unknown, opts: { onSuccess?: (r: unknown) => void; onError?: (e: unknown) => void }) => opts.onError?.(previewError),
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

// Types a new quantity into the seats input and lets the preview debounce elapse.
function previewQuantity(el: HTMLElement, quantity: number) {
  const input = el.querySelector('[data-testid="billing-seats-change-input"]') as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(input, String(quantity)); input.dispatchEvent(new Event("input", { bubbles: true })); });
  act(() => { vi.advanceTimersByTime(SEATS_PREVIEW_DEBOUNCE_MS); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
});

describe("Seat floor banner", () => {
  it("renders the banner with the numbers from a seat_floor body", () => {
    lang = "en";
    // Same shape as the server's SeatFloorError body.
    previewError = apiErrorFrom(400, "/billing/seats/preview", {
      error: "Bad Request",
      message: "this workspace has 5 active member(s); remove 2 more before lowering to 3 seat(s)",
      code: "seat_floor",
      activeMemberCount: 5,
      mustRemove: 2,
    });

    const el = render();
    previewQuantity(el, 3);

    const banner = el.querySelector('[data-testid="billing-seats-floor-error"]');
    expect(banner, "floor banner rendered").toBeTruthy();
    expect(banner!.textContent).toBe(
      copy("billing.seatsFloorErrorTitle") +
      copy("billing.seatsFloorError").replace("{{activeMemberCount}}", "5").replace("{{mustRemove}}", "2"),
    );
  });

  it("does not render the banner when the body has no counts", () => {
    lang = "en";
    const err = apiErrorFrom(400, "/billing/seats/preview", { error: "Bad Request", code: "seat_floor", message: "…" });
    expect(err.activeMemberCount, "the body has no counts").toBeUndefined();
    previewError = err;

    const el = render();
    previewQuantity(el, 3);

    expect(el.querySelector('[data-testid="billing-seats-floor-error"]'), "no banner without counts").toBeNull();
  });
});
