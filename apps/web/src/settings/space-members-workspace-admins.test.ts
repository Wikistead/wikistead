// @vitest-environment happy-dom
//
// Workspace admins appear on the space roster as read-only automatic rows (Full access, the
// "workspace admin" note, "(you)" on your own row). An admin with a direct grant has one row, the
// direct one with the note. Many admins collapse into one expandable row.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { splitWorkspaceAdmins, WORKSPACE_ADMINS_COLLAPSE_ABOVE } from "./workspace-admin-rows";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: { count?: number }) => (o?.count !== undefined ? `${k}:${o.count}` : k), i18n: { language: "en" } }),
}));

vi.mock("react-router-dom", () => ({
  useOutletContext: () => ({ spaceId: "space-1", name: "Engineering" }),
}));

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
const settled = (data: unknown) => ({ data, isLoading: false, isError: false, refetch: vi.fn() });

let accessState: ReturnType<typeof settled>;
let adminsState: { data: unknown; isLoading: boolean; isError: boolean; refetch: () => void };

vi.mock("../data/queries", () => ({
  useSpaceAccess: () => accessState,
  useGrantSpaceAccess: () => idle,
  useRevokeSpaceAccess: () => idle,
  useMemberCandidates: () => ({ data: [] }),
  useTenantGroups: () => ({ data: [] }),
  useGroupSources: () => ({ data: { available: true }, isError: false }),
  useEntitlements: () => ({ data: undefined }),
  useCommentOpen: () => ({ data: { members: false, guests: false }, isLoading: false }),
  useSetCommentOpen: () => idle,
  useResolvedSpace: () => ({ capability: "manage" }),
  useAssignableRoles: () => ({ data: { custom: [] } }),
  useRoleAssignments: () => settled([]),
  useAssignRole: () => idle,
  useUnassignRole: () => idle,
  useSpaceWorkspaceAdmins: () => adminsState,
}));

vi.mock("./GranteeRoleForm", () => ({ GranteeRoleForm: () => null }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { SpaceMembersTab } = await import("./SpaceMembersTab");

let host: HTMLDivElement;
let root: Root;
function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(SpaceMembersTab)); });
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

const inherited = () => Array.from(host.querySelectorAll('[data-testid="space-member-inherited"]'));
const OWNER = { grantee: "user:owner", capability: "manage", displayName: "Owner", changeable: true, revocable: true };

describe("workspace admins on the space roster", () => {
  it("an admin without a grant gets a read-only Full access row with the note and (you)", () => {
    accessState = settled([OWNER]);
    adminsState = settled([{ grantee: "user:me", displayName: "Me", self: true }]);
    render();
    const rows = inherited();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.getAttribute("data-principal")).toBe("user:me");
    expect(row.textContent).toContain("Me");
    expect(row.textContent).toContain("members.you");
    expect(row.textContent).toContain("spaceMembers.workspaceAdminNote");
    expect(row.querySelector('[data-cap="manage"]'), "drawn as Full access").not.toBeNull();
    expect(row.getAttribute("data-tip"), "says where the access is taken away").toBe("spaceMembers.workspaceAdminTip");
    // Read-only: nothing on the row changes or removes it.
    expect(row.querySelector("button"), "no revoke button").toBeNull();
    expect(row.querySelector('[data-testid="space-member-role-select"]'), "no role picker").toBeNull();
    expect(row.querySelector("select, [role=combobox]")).toBeNull();
    // The direct roster is untouched and the empty claim is still about direct grants only.
    expect(host.querySelectorAll('[data-testid="space-member-item"]')).toHaveLength(1);
  });

  it("an admin with a direct grant has one row, the direct one with the note", () => {

    accessState = settled([OWNER]);
    adminsState = settled([{ grantee: "user:owner", displayName: "Owner", self: true }]);
    render();
    expect(inherited(), "no second row for the same person").toHaveLength(0);
    const direct = host.querySelector('[data-testid="space-member-item"][data-principal="user:owner"]');
    expect(direct?.querySelector('[data-testid="space-member-admin-note"]'), "the direct row says it is also automatic").not.toBeNull();
  });

  it("an admin group is named as a group", () => {
    accessState = settled([]);
    adminsState = settled([{ grantee: "group:abc#member", groupName: "Ops" }]);
    render();
    expect(inherited()[0]?.textContent).toContain("Ops (spaceMembers.group)");
  });

  it(`more than ${WORKSPACE_ADMINS_COLLAPSE_ABOVE} admins collapse into one expandable row`, () => {
    accessState = settled([]);
    const n = WORKSPACE_ADMINS_COLLAPSE_ABOVE + 2;
    adminsState = settled(Array.from({ length: n }, (_, i) => ({ grantee: `user:a${i}`, displayName: `Admin ${i}` })));
    render();
    const toggle = host.querySelector('[data-testid="space-member-admins-toggle"]') as HTMLButtonElement | null;
    expect(toggle?.textContent).toContain(`spaceMembers.workspaceAdminsSummary:${n}`);
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(inherited(), "collapsed").toHaveLength(0);
    act(() => toggle!.click());
    expect(inherited(), "expanded").toHaveLength(n);
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  });

  it(`${WORKSPACE_ADMINS_COLLAPSE_ABOVE} or fewer are listed directly (no summary row)`, () => {
    accessState = settled([]);
    adminsState = settled(Array.from({ length: WORKSPACE_ADMINS_COLLAPSE_ABOVE }, (_, i) => ({ grantee: `user:a${i}` })));
    render();
    expect(host.querySelector('[data-testid="space-member-admins-summary"]')).toBeNull();
    expect(inherited()).toHaveLength(WORKSPACE_ADMINS_COLLAPSE_ABOVE);
  });

  it("no admins (a personal space answers an empty list): no automatic rows", () => {
    accessState = settled([OWNER]);
    adminsState = settled([]);
    render();
    expect(inherited()).toHaveLength(0);
    expect(host.querySelector('[data-testid="space-member-admins-summary"]')).toBeNull();
  });

  it("a failed admin read is a load failure, not a roster without admins", () => {
    accessState = settled([]);
    adminsState = { data: undefined, isLoading: false, isError: true, refetch: vi.fn() };
    render();
    expect(host.querySelector('[data-testid="space-members-failed"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="space-members-empty"]')).toBeNull();
  });
});

describe("splitWorkspaceAdmins", () => {
  it("folds a directly granted admin into the direct row and keeps the rest automatic", () => {
    const s = splitWorkspaceAdmins(
      [{ grantee: "user:a" }, { grantee: "user:b" }, { grantee: "group:g#member" }],
      new Set(["user:a", "user:x"]),
    );
    expect(s.automatic.map((a) => a.grantee)).toEqual(["user:b", "group:g#member"]);
    expect([...s.noted]).toEqual(["user:a"]);
    expect(s.collapsed).toBe(false);
  });
});
