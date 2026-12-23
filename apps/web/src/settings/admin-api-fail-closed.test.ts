// AdminApiTab falls back to the least permissive key scope when the policy fetch is loading or failed.
// ApiKeysPanel is stubbed and echoes the props it receives.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

vi.mock("./ApiKeysPanel", () => ({
  ApiKeysPanel: (props: { canIssue: boolean; maxScope: string }) =>
    createElement("div", { "data-testid": "stub-api-keys-panel", "data-can-issue": String(props.canIssue), "data-max-scope": props.maxScope }),
}));

let policyData: { maxScope: string; maxAgeDays: number | null } | undefined;
let policyIsError = false;
let policyIsLoading = false;
let policyRefetch: ReturnType<typeof vi.fn>;
let keysIsError = false;
let keysRefetch: ReturnType<typeof vi.fn>;

vi.mock("../data/queries", () => ({
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useApiKeys: () => ({ data: [], isError: keysIsError, refetch: (...a: unknown[]) => keysRefetch(...a) }),
  useApiPolicy: () => ({ data: policyData, isError: policyIsError, isLoading: policyIsLoading, refetch: (...a: unknown[]) => policyRefetch(...a) }),
  useUpdateApiPolicy: () => ({ mutate: vi.fn() }),
}));

const { AdminApiTab } = await import("./AdminApiTab");

let host: HTMLDivElement;
let root: Root;

function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(AdminApiTab)); });
  return host;
}

beforeEach(() => {
  policyData = undefined;
  policyIsError = false;
  policyIsLoading = false;
  policyRefetch = vi.fn();
  keysIsError = false;
  keysRefetch = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("AdminApiTab policy fallback", () => {
  it("passes a \"write\" policy through", () => {
    policyData = { maxScope: "write", maxAgeDays: null };
    const el = draw();
    const stub = el.querySelector('[data-testid="stub-api-keys-panel"]') as HTMLElement;
    expect(stub.dataset.canIssue).toBe("true");
    expect(stub.dataset.maxScope).toBe("write");
    expect(el.querySelector('[data-testid="admin-api-policy-failed"]')).toBeFalsy();
  });

  it("falls back to \"read\" when the policy read fails", () => {
    // `data` is undefined both while loading and after a failure.
    policyData = undefined;
    policyIsError = true;
    const el = draw();
    const stub = el.querySelector('[data-testid="stub-api-keys-panel"]') as HTMLElement;
    expect(stub.dataset.maxScope, "falls back to read").toBe("read");
    expect(stub.dataset.canIssue, "issuing disabled").toBe("false");
    expect(el.querySelector('[data-testid="admin-api-policy-failed"]'), "LoadFailed shown instead of the select").toBeTruthy();
    expect(el.querySelector('[data-testid="api-policy"]')).toBeFalsy();
  });

  it("refetches the policy on retry", () => {
    policyIsError = true;
    const el = draw();
    const retry = el.querySelector('[data-testid="admin-api-policy-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(policyRefetch).toHaveBeenCalledTimes(1);
  });

  it("shows LoadFailed and hides the panel when the keys read fails", () => {
    keysIsError = true;
    const el = draw();
    expect(el.querySelector('[data-testid="admin-api-keys-failed"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="stub-api-keys-panel"]'), "keys panel hidden").toBeFalsy();
  });
});
