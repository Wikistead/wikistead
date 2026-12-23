// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { apiErrorFrom } from "../data/apiClient";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string | string[]) => (Array.isArray(k) ? k[k.length - 1] : k), i18n: { language: "en" } }),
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

function previewQuantity(el: HTMLElement, quantity: number) {
  const input = el.querySelector('[data-testid="billing-seats-change-input"]') as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(input, String(quantity)); input.dispatchEvent(new Event("input", { bubbles: true })); });
  act(() => { vi.advanceTimersByTime(SEATS_PREVIEW_DEBOUNCE_MS); });
}

function resolvedDescription(input: HTMLElement): Element | null {
  const id = input.getAttribute("aria-describedby");
  return id ? document.getElementById(id) : null;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  previewError = null;
  vi.useRealTimers();
});

describe("seat quantity input aria", () => {
  it("is neither described nor invalid before a refusal", () => {
    previewError = null;
    const el = render();
    const input = el.querySelector('[data-testid="billing-seats-change-input"]') as HTMLInputElement;
    expect(input.getAttribute("aria-describedby")).toBeNull();
    expect(input.getAttribute("aria-invalid")).not.toBe("true");
  });

  it("references the error band and is invalid after a seat_floor refusal", () => {
    previewError = apiErrorFrom(400, "/billing/seats/preview", {
      error: "Bad Request",
      message: "this workspace has 5 active member(s); remove 2 more before lowering to 3 seat(s)",
      code: "seat_floor",
      activeMemberCount: 5,
      mustRemove: 2,
    });

    const el = render();
    previewQuantity(el, 3);

    const input = el.querySelector('[data-testid="billing-seats-change-input"]') as HTMLInputElement;
    const band = el.querySelector('[data-testid="billing-seats-floor-error"]') as HTMLElement;
    expect(band, "floor banner rendered").not.toBeNull();
    expect(band.id, "band has an id").toBeTruthy();
    expect(resolvedDescription(input), "aria-describedby points at the band").toBe(band);
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });
});
