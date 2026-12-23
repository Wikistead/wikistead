// @vitest-environment happy-dom
// The Roles tab: presets in ladder order, can/cannot summaries, member defaults in the member row,
// and creating custom roles from a copy or blank.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { canCannotParts, canCannotSentence, effectiveCaps, SPACE_ROLE_VOCAB, TENANT_ROLE_VOCAB, BUILTIN_EFFECTIVE_CAPS } from "./role-nouns";

const created: unknown[] = [];
const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() });
const roles = {
  // deliberately not in ladder order
  builtIn: [
    { name: "manager", capabilities: ["view", "comment", "edit", "publish", "delete", "share", "settings"] },
    { name: "moderator", capabilities: ["view", "comment", "edit", "publish", "moderate"] },
    { name: "editor", capabilities: ["view", "comment", "edit", "publish"] },
    { name: "viewer", capabilities: ["view"] },
    { name: "commenter", capabilities: ["comment"] },
  ],
  custom: [
    { id: "r1", name: "Reviewer", capabilities: ["view", "comment"], scope: "resource", holderCount: 0 },
    { id: "r2", name: "Publisher", capabilities: ["view", "publish"], scope: "resource", holderCount: 0 },
  ],
};
vi.mock("../data/queries", () => ({
  useRoles: () => ({ data: roles, isError: false, refetch: vi.fn() }),
  useCreateRole: () => ({ ...mutation(), mutate: (v: unknown) => created.push(v) }),
  useUpdateRole: () => mutation(),
  useDeleteRole: () => mutation(),
  useTenantRoleDefaults: () => ({ data: { member: { createSpaces: true, issueApiKeys: false } }, isError: false, refetch: vi.fn() }),
  useSetTenantRoleDefaults: () => mutation(),
  useEntitlements: () => ({ isError: false, data: { customRoles: true, requiredPlans: { customRoles: "team" } } }),
}));
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o && typeof o === "object" ? `${k}(${Object.values(o).join("|")})` : k), i18n: { language: "en" } }),
}));
vi.mock("../ui/UpgradeAction", () => ({ UpgradeAction: () => null }));
vi.mock("../ui/RoleTip", () => ({ RoleTip: ({ children }: { children: unknown }) => children, RoleCaps: () => null }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ tenantId: "tenant_x", sub: "u1", role: "admin" }) }));

const { AdminRolesTab, PRESET_ROWS, sameAsCommentPreset } = await import("./AdminRolesTab");

let root: Root | null = null;
let host: HTMLElement | null = null;
function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host!); root.render(createElement(MemoryRouter, null, createElement(AdminRolesTab))); });
  return host;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); created.length = 0; });
const q = (h: ParentNode, id: string) => h.querySelector(`[data-testid="${id}"]`);
const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });
const idT = (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join("|")})` : k);

describe("Role can/cannot summary", () => {
  it("uses effectiveCaps for can at space scope", () => {
    for (const cap of Object.keys(BUILTIN_EFFECTIVE_CAPS)) {
      expect(canCannotParts({ builtinCapability: cap, scope: "space" }).can, cap).toEqual(effectiveCaps({ builtinCapability: cap, scope: "space" }));
    }
  });
  it("lists the remaining capabilities as cannot", () => {
    const edit = canCannotParts({ builtinCapability: "edit", scope: "space" });
    expect([...edit.can, ...edit.cannot].filter((c) => c !== "manage").sort()).toEqual([...SPACE_ROLE_VOCAB].sort());
    expect(edit.cannot).toEqual(expect.arrayContaining(["delete", "share", "settings"]));
    expect(edit.cannot).not.toContain("comment");
    expect(canCannotParts({ builtinCapability: "manage", scope: "space" }).cannot).toEqual([]);
    const tenant = canCannotParts({ roleCapabilities: ["createSpaces"], scope: "tenant" });
    expect(tenant.cannot).toEqual(TENANT_ROLE_VOCAB.filter((c) => c !== "createSpaces"));
  });
  it("prints both halves, or only can when nothing is left", () => {
    expect(canCannotSentence(idT, { builtinCapability: "comment", scope: "space" }))
      .toMatch(/^adminRoles\.canCannot\(adminRoles\.cap\.view.*adminRoles\.cap\.comment\|adminRoles\.cap\.edit/);
    expect(canCannotSentence(idT, { builtinCapability: "manage", scope: "space" })).toMatch(/^adminRoles\.canOnly\(/);
  });
});

describe("Role presets", () => {
  it("renders presets in ladder order regardless of server order", () => {
    const h = render();
    const ids = Array.from(h.querySelectorAll('[data-testid^="builtin-role-"]')).map((e) => e.getAttribute("data-testid"));
    expect(ids.filter((i) => !/member|admin/.test(i!))).toEqual(PRESET_ROWS.map((n) => `builtin-role-${n}`));
    expect(q(h, "builtin-role-moderator"), "no separate moderator row").toBeNull();
    expect(q(q(h, "builtin-role-editor")!, "role-moderator-addon-note")).toBeTruthy();
  });
});

describe("Member defaults in the member row", () => {
  it("shows the summary and opens the switches on Change", () => {
    const h = render();
    const row = q(h, "builtin-role-member")!;
    expect(q(row, "role-caps-line")!.textContent).toBe("adminRoles.memberCan(adminRoles.cap.createSpaces)");
    expect(q(h, "member-defaults")).toBeNull();
    click(q(row, "member-defaults-toggle"));
    expect(q(row, "member-defaults")).toBeTruthy();
    expect(q(row, "member-defaults-cap-createSpaces")).toBeTruthy();
  });
});

describe("Creating custom roles", () => {
  it("prefills the editor when copying a preset", () => {
    const h = render();
    click(q(h, "role-copy-editor"));
    const resource = q(h, "roles-list-resource")!;
    expect((q(resource, "role-name-input") as HTMLInputElement).value).toBe("adminRoles.copyName(roleNames.editor)");
    for (const c of ["view", "comment", "edit", "publish"]) expect((q(resource, `role-cap-${c}`) as HTMLInputElement).checked, c).toBe(true);
    expect((q(resource, "role-cap-delete") as HTMLInputElement).checked).toBe(false);
    expect(q(resource, "role-editor-caps-line")!.textContent).toMatch(/^adminRoles\.canCannot\(/);
    click(q(resource, "role-save"));
    expect(created).toEqual([{ name: "adminRoles.copyName(roleNames.editor)", capabilities: ["view", "comment", "edit", "publish"], scope: "resource" }]);
  });
  it("creates a blank workspace role without asking for scope", () => {
    const h = render();
    click(q(h, "role-create-tenant"));
    const tenant = q(h, "roles-list-tenant")!;
    expect(q(tenant, "role-cap-createSpaces")).toBeTruthy();
    expect(q(tenant, "role-cap-view"), "space capabilities not shown").toBeNull();
    expect(q(h, "role-scope-segments")).toBeNull();
  });
});

describe("Custom role matching Can comment", () => {
  it("matches only view/comment sets that include comment", () => {
    expect(sameAsCommentPreset(["comment"])).toBe(true);
    expect(sameAsCommentPreset(["view", "comment"])).toBe(true);
    expect(sameAsCommentPreset(["view"])).toBe(false);
    expect(sameAsCommentPreset(["comment", "edit"])).toBe(false);
  });
  it("shows the hint only on the matching row", () => {
    const h = render();
    const rows = Array.from(h.querySelectorAll('[data-testid="custom-role-row"]'));
    const reviewer = rows.find((r) => r.textContent?.includes("Reviewer"))!;
    const publisher = rows.find((r) => r.textContent?.includes("Publisher"))!;
    expect(q(reviewer, "role-same-as-commenter")).toBeTruthy();
    expect(q(publisher, "role-same-as-commenter")).toBeNull();
  });
});
