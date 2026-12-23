// @vitest-environment happy-dom
// The Roles tab (queries mocked): the upgrade notice without custom roles, each row's capability line,
// and links to where roles are assigned.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() });
let customRoles: boolean | undefined = true;
const roles = {
  builtIn: [{ name: "viewer", capabilities: ["view"] }, { name: "manager", capabilities: ["view"] }],
  custom: [{ id: "r1", name: "Reviewer", capabilities: ["view", "comment"], scope: "resource", holderCount: 0 }],
};
vi.mock("../data/queries", () => ({
  useRoles: () => ({ data: roles, isError: false, refetch: vi.fn() }),
  useCreateRole: () => mutation(),
  useUpdateRole: () => mutation(),
  useDeleteRole: () => mutation(),
  useTenantRoleDefaults: () => ({ data: { member: { createSpaces: true, issueApiKeys: false } } }),
  useSetTenantRoleDefaults: () => mutation(),
  useEntitlements: () => ({ isError: false, data: customRoles === undefined ? undefined : { customRoles, requiredPlans: { customRoles: "team" } } }),
}));
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown> | string) => (o && typeof o === "object" && "caps" in o ? `${k}:${String(o.caps)}` : o && typeof o === "object" && "can" in o ? `${k}:${String(o.can)}|${String(o.cannot)}` : k), i18n: { language: "en" } }),
}));
vi.mock("../ui/UpgradeAction", () => ({ UpgradeAction: () => null }));
vi.mock("../ui/RoleTip", () => ({ RoleTip: ({ children }: { children: unknown }) => children, RoleCaps: () => null }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ tenantId: "tenant_x", sub: "u1", role: "admin" }) }));

const { AdminRolesTab } = await import("./AdminRolesTab");

let root: Root | null = null;
let host: HTMLElement | null = null;
function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host!); root.render(createElement(MemoryRouter, null, createElement(AdminRolesTab))); });
  return host;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); customRoles = true; });
const q = (h: HTMLElement, id: string) => h.querySelector(`[data-testid="${id}"]`);

describe("custom roles entitlement", () => {
  it("shows the upgrade notice without it, with no create button and built-ins still listed", () => {
    customRoles = false;
    const h = render();
    expect(q(h, "roles-upgrade")).toBeTruthy();
    expect(q(h, "role-create")).toBeNull();
    expect(q(h, "builtin-role-viewer")).toBeTruthy();
    expect(q(h, "builtin-role-admin")).toBeTruthy();
  });
  it("shows the create button and no notice with it", () => {
    customRoles = true;
    const h = render();
    expect(q(h, "roles-upgrade")).toBeNull();
    expect(q(h, "role-create")).toBeTruthy();
  });
  it("does not lock the tab while the entitlement is loading", () => {
    customRoles = undefined;
    const h = render();
    expect(q(h, "roles-upgrade")).toBeNull();
    expect(q(h, "role-create")).toBeTruthy();
  });
});

describe("role rows", () => {
  it("show a capability line from the effective-capability table", () => {
    const h = render();
    const lines = h.querySelectorAll('[data-testid="role-caps-line"]');
    // member + admin + 2 built-in space roles + 1 custom role
    expect(lines.length).toBe(5);
    const viewer = q(h, "builtin-role-viewer")!.querySelector('[data-testid="role-caps-line"]')!.textContent;
    // The line also lists what the role cannot do.
    expect(viewer).toMatch(/^adminRoles\.canCannot:/);
    expect(viewer).toContain("adminRoles.cap.view");
    const manager = q(h, "builtin-role-manager")!.querySelector('[data-testid="role-caps-line"]')!.textContent!;
    expect(manager, "includes implied capabilities").toContain("adminRoles.cap.moderate");
  });
  it("each section links to where its roles are assigned", () => {
    const h = render();
    expect(q(h, "roles-assign-tenant-link")?.getAttribute("href")).toBe("/admin/members");
    expect(q(h, "roles-assign-resource-link")?.getAttribute("href")).toBe("/admin/spaces");
  });
});
