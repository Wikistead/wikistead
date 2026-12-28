// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() });
const muts = { create: mutation(), update: mutation(), del: mutation(), defaults: mutation() };
const roles = {
  builtIn: [{ name: "viewer", capabilities: ["view"] }, { name: "manager", capabilities: ["view"] }],
  custom: [
    { id: "r-held", name: "Reviewer", capabilities: ["view", "comment"], scope: "resource", holderCount: 3 },
    { id: "r-idle", name: "Archivist", capabilities: ["view", "delete"], scope: "resource", holderCount: 0 },
    { id: "r-other", name: "Proofreader", capabilities: ["view"], scope: "resource", holderCount: 0 },
    { id: "t-1", name: "Spacemaker", capabilities: ["createSpaces"], scope: "tenant", holderCount: 1 },
  ],
};

vi.mock("../data/queries", () => ({
  useRoles: () => ({ data: roles, isError: false, refetch: vi.fn() }),
  useCreateRole: () => muts.create,
  useUpdateRole: () => muts.update,
  useDeleteRole: () => muts.del,
  useTenantRoleDefaults: () => ({ data: { member: { createSpaces: true, issueApiKeys: false } } }),
  useSetTenantRoleDefaults: () => muts.defaults,
  useEntitlements: () => ({ isError: false, data: { customRoles: true } }),
}));
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o && typeof o === "object" && "count" in o ? `${k}#${String(o.count)}` : k), i18n: { language: "en" } }),
}));
// Render only the RoleTip trigger. The tooltip is covered elsewhere.
vi.mock("../ui/RoleTip", () => ({ RoleTip: ({ children }: { children: unknown }) => children, RoleCaps: () => null }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ tenantId: "tenant_x", sub: "u1", role: "admin" }) }));

const { AdminRolesTab } = await import("./AdminRolesTab");

let host: HTMLDivElement;
let root: Root;
const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });

function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(AdminRolesTab))); });
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = "";
  for (const m of Object.values(muts)) m.mutate.mockReset();
});

describe("the capability grid", () => {
  it("groups the resource capabilities by purpose, describes each, and marks the powerful group", () => {
    render();
    click(q("role-create"));
    for (const g of ["read", "write", "admin"]) expect(q(`role-cap-group-${g}`), g).not.toBeNull();
    expect(q("role-cap-group-read")!.textContent).toContain("adminRoles.cap.view");
    expect(q("role-cap-group-admin")!.querySelector('[data-testid="role-cap-delete"]')).not.toBeNull();
    expect(q("role-cap-group-admin")!.querySelector('[data-testid="role-cap-manageAccess"]')).not.toBeNull();
    expect(q("role-cap-powerful")!.closest('[data-testid="role-cap-group-admin"]')).not.toBeNull();
    for (const c of ["view", "comment", "edit", "publish", "delete", "share", "settings", "moderate", "manageAccess"]) {
      expect(q(`role-cap-desc-${c}`)?.textContent, c).toBe(`adminRoles.capDesc.${c}`);
    }
  });

  it("marks the workspace capabilities that decide who signs in or what is paid", () => {
    render();
    click(q("role-create-tenant"));
    const marked = Array.from(document.body.querySelectorAll('[data-testid*="-strong-"]')).map((e) => e.getAttribute("data-testid")!.split("-strong-")[1]);
    expect(marked.sort()).toEqual(["manageBilling", "manageConnections"]);
  });

  it("shows the member-default policy as a plain list", () => {
    render();
    click(q("member-defaults-toggle")); // the switches open in place under the member row
    expect(q("member-defaults-cap-groups")).toBeNull();
    expect(q("member-defaults-cap-createSpaces")).not.toBeNull();
  });
});

const row = (name: string) => Array.from(document.body.querySelectorAll('[data-testid="custom-role-row"]')).find((r) => r.textContent?.includes(name))!;
const inRow = (name: string, id: string) => row(name).querySelector(`[data-testid="${id}"]`);

describe("editing and deleting held roles", () => {
  it("shows the assignment count only for held roles", () => {
    render();
    expect(inRow("Reviewer", "role-holder-count")?.textContent).toBe("adminRoles.holderCount#3");
    expect(inRow("Archivist", "role-holder-count")).toBeNull();
  });

  it("confirms capability edits on a held role with the count and diff", () => {
    render();
    click(inRow("Reviewer", "role-edit-caps"));
    click(inRow("Reviewer", "custom-cap-edit"));
    expect(muts.update.mutate, "nothing saved before the confirm").not.toHaveBeenCalled();
    expect(q("confirm-message")?.textContent).toBe("adminRoles.editImpactBody#3");
    expect(q("role-edit-impact-added")?.textContent).toBe("adminRoles.editImpactAdded");
    click(q("role-edit-impact-confirm"));
    expect(muts.update.mutate).toHaveBeenCalledTimes(1);
    expect(muts.update.mutate.mock.calls[0]![0]).toEqual({ id: "r-held", name: "Reviewer", capabilities: ["view", "comment", "edit"] });
  });

  it("saves edits to an unused role directly", () => {
    render();
    click(inRow("Archivist", "role-edit-caps"));
    click(inRow("Archivist", "custom-cap-edit"));
    expect(q("role-edit-impact-confirm")).toBeNull();
    expect(muts.update.mutate).toHaveBeenCalledTimes(1);
  });

  it("asks what happens to holders when deleting a held role", () => {
    render();
    click(inRow("Reviewer", "role-delete"));
    expect(q("confirm-message")?.textContent).toBe("adminRoles.deleteHolders#3");
    expect(q("role-delete-holders")).not.toBeNull();
    click(q("role-delete-confirm"));
    expect(muts.del.mutate.mock.calls[0]![0]).toEqual({ id: "r-held", holders: "remove" });
  });

  it("can move holders to another role of the same scope", () => {
    render();
    click(inRow("Reviewer", "role-delete"));
    click(q("role-delete-holders-move"));
    click(q("role-delete-confirm"));
    // The first other role of the same scope. Tenant roles are not offered.
    expect(muts.del.mutate.mock.calls[0]![0]).toEqual({ id: "r-held", moveTo: "r-idle" });
  });

  it("deletes an unused role without asking about holders", () => {
    render();
    click(inRow("Archivist", "role-delete"));
    expect(q("role-delete-holders")).toBeNull();
    click(q("role-delete-confirm"));
    expect(muts.del.mutate.mock.calls[0]![0]).toEqual({ id: "r-idle" });
  });
});

describe("duplicating a role", () => {
  it("opens the create form on a copy with the same scope and capabilities and a new name", () => {
    render();
    click(inRow("Archivist", "role-duplicate"));
    expect((q("role-name-input") as HTMLInputElement).value).toBe("adminRoles.copyName");
    expect((q("role-cap-delete") as HTMLInputElement).checked).toBe(true);
    expect((q("role-cap-comment") as HTMLInputElement).checked).toBe(false);
    click(q("role-save"));
    expect(muts.create.mutate.mock.calls[0]![0]).toEqual({ name: "adminRoles.copyName", capabilities: ["view", "delete"], scope: "resource" });
  });
});
