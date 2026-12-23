// @vitest-environment happy-dom
// The roster comes from two queries: the empty message waits for both, the failure message covers both.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

vi.mock("react-router-dom", () => ({
  useOutletContext: () => ({ spaceId: "space-1", name: "Engineering" }),
}));

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };

// Each test drives `access` through pending itself (see `accessState`). Other hooks stay settled.
let accessState: { data: unknown; isLoading: boolean; isError: boolean; refetch: () => void };
let roleAssignmentsState: { data: unknown; isLoading: boolean; isError: boolean; refetch: () => void };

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
  useRoleAssignments: () => roleAssignmentsState,
  useAssignRole: () => idle,
  useUnassignRole: () => idle,
  useSpaceWorkspaceAdmins: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
}));

vi.mock("./GranteeRoleForm", () => ({ GranteeRoleForm: () => null }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { SpaceMembersTab } = await import("./SpaceMembersTab");

let host: HTMLDivElement;
let root: Root;

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(SpaceMembersTab)); });
  return host;
}

const PENDING = { data: undefined, isLoading: true, isError: false, refetch: vi.fn() };
const EMPTY_SETTLED = { data: [], isLoading: false, isError: false, refetch: vi.fn() };

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("SpaceMembersTab while access or roleAssignments is loading", () => {
  it("hides the empty message while access is pending", async () => {
    accessState = PENDING;
    roleAssignmentsState = EMPTY_SETTLED;
    await render();
    expect(host.querySelector('[data-testid="space-members-empty"]'), "access has not answered yet").toBeNull();
  });

  it("hides the empty message while roleAssignments is pending", async () => {
    accessState = EMPTY_SETTLED;
    roleAssignmentsState = PENDING;
    await render();
    expect(host.querySelector('[data-testid="space-members-empty"]'), "roleAssignments has not answered yet").toBeNull();
  });

  it("shows the empty message once both settle empty", async () => {
    accessState = EMPTY_SETTLED;
    roleAssignmentsState = EMPTY_SETTLED;
    await render();
    expect(host.querySelector('[data-testid="space-members-empty"]'), "both queries answered: nobody has access").not.toBeNull();
  });

  it("renders the row once both settle with a grant", async () => {
    accessState = { data: [{ grantee: "user:alice", capability: "view", changeable: true, revocable: true }], isLoading: false, isError: false, refetch: vi.fn() };
    roleAssignmentsState = EMPTY_SETTLED;
    await render();
    expect(host.querySelector('[data-testid="space-member-item"]'), "the real grant row must render").not.toBeNull();
    expect(host.querySelector('[data-testid="space-members-empty"]')).toBeNull();
    expect(host.querySelector('[data-testid="space-members-skeleton"]')).toBeNull();
  });
});
