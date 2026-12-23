// @vitest-environment happy-dom
// While the entitlement is loading, AdminAuditTab keeps its heading and shows a delayed skeleton.
// entitlement-pending-flash.test.ts checks that the controls stay hidden.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

const PENDING = { data: undefined, error: null, isPending: true, isLoading: true } as const;
const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };

vi.mock("../data/queries", () => ({
  useAuditLog: () => PENDING,
  useAuditVerify: () => idle,
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ sub: "u1", role: "admin", tenant: { plan: "team" } }) }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => PENDING, useMutation: () => idle, useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));

const { AdminAuditTab } = await import("./AdminAuditTab");

let host: HTMLDivElement;
let root: Root;

async function render(el: unknown = AdminAuditTab) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(el as never)); });
  return host;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
});

describe("AdminAuditTab while the entitlement is loading", () => {
  it("keeps the heading", async () => {
    await render();
    expect(host.querySelector('[data-settings-heading]'), "heading rendered").not.toBeNull();
    expect(host.textContent).toContain("adminAudit.title");
  });

  it("shows no skeleton for a fast load", async () => {
    await render();
    act(() => { vi.advanceTimersByTime(100); });
    expect(host.querySelector('[data-testid="admin-audit-skeleton"]')).toBeNull();
  });

  it("shows the skeleton after the delay", async () => {
    await render();
    act(() => { vi.advanceTimersByTime(200); });
    expect(host.querySelector('[data-testid="admin-audit-skeleton"]'), "skeleton shown after 150ms").not.toBeNull();
  });
});
