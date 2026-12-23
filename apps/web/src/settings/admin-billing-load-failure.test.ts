// Failed `/billing/status` or `/billing/usage` fetches render LoadFailed with retry. A failed status
// must not fall into the self-hosted branch, since `!status.data?.billingEnabled` is true when data is
// undefined.
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, Fragment, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string | string[]) => (Array.isArray(k) ? k[0] : k), i18n: { language: "en" } }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
// Renders `description` too: it carries the self-hosted notice the tests check for.
vi.mock("./SettingsShell", () => ({
  SettingsPane: ({ children, description }: { children: unknown; description?: unknown }) =>
    createElement(Fragment, null, description as never, children as never),
}));

let statusIsError = false;
let statusRefetch: ReturnType<typeof vi.fn>;
let usageIsError = false;
let usageRefetch: ReturnType<typeof vi.fn>;
vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useBillingStatus: () => (statusIsError
    ? { isLoading: false, isError: true, data: undefined, refetch: (...a: unknown[]) => statusRefetch(...a) }
    : { isLoading: false, isError: false, data: { plan: "pro", billingEnabled: true, checkout: null }, refetch: (...a: unknown[]) => statusRefetch(...a) }),
  useBillingUsage: () => (usageIsError
    ? { isError: true, data: undefined, refetch: (...a: unknown[]) => usageRefetch(...a) }
    : { isError: false, data: { resources: [], storage: { used: 0, allowance: null }, openDocuments: null, seats: { billableMemberCount: 3, seatQuantity: 5 } }, refetch: (...a: unknown[]) => usageRefetch(...a) }),
  useEntitlements: () => ({ data: { branding: true } }),
  useCheckout: () => ({ isPending: false, mutate: vi.fn() }),
  usePortal: () => ({ isPending: false, mutate: vi.fn() }),
  useCustomDomains: () => ({ data: [] }),
  useSeatsPreview: () => ({ isPending: false, mutate: vi.fn() }),
  useChangeSeats: () => ({ isPending: false, mutate: vi.fn() }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }),
}));

const { AdminBillingTab } = await import("./AdminBillingTab");

let host: HTMLDivElement;
let root: Root;
function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(AdminBillingTab)); });
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  statusIsError = false;
  usageIsError = false;
});

describe("AdminBillingTab load failures", () => {
  it("shows the plan when the status fetch succeeds", () => {
    statusRefetch = vi.fn();
    usageRefetch = vi.fn();
    const el = draw();
    expect(el.querySelector('[data-testid="billing-selfhosted"]')).toBeNull();
    expect(el.querySelector('[data-testid="billing-plan"]')).toBeTruthy();
  });

  it("shows LoadFailed, not the self-hosted notice, when status fails", () => {
    statusIsError = true;
    statusRefetch = vi.fn();
    usageRefetch = vi.fn();
    const el = draw();
    expect(el.querySelector('[data-testid="billing-selfhosted"]'), "no self-hosted notice").toBeNull();
    expect(el.querySelector('[data-testid="billing-plan"]')).toBeNull();
    const retry = el.querySelector('[data-testid="billing-status-failed-retry"]') as HTMLButtonElement;
    expect(retry, "retry rendered").toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(statusRefetch).toHaveBeenCalledTimes(1);
  });

  it("shows LoadFailed for a failed usage fetch, not zero usage", () => {
    usageIsError = true;
    statusRefetch = vi.fn();
    usageRefetch = vi.fn();
    const el = draw();
    expect(el.querySelector('[data-testid="billing-plan"]'), "plan still shown").toBeTruthy();
    expect(el.querySelector('[data-testid="billing-seats"]')).toBeNull();
    expect(el.querySelector('[data-testid="billing-seats-unknown"]'), "no unknown seats state").toBeNull();
    const retry = el.querySelector('[data-testid="billing-usage-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(usageRefetch).toHaveBeenCalledTimes(1);
  });
});
