// @vitest-environment happy-dom
// MembersPage shows a loading state until the first roster arrives (never an empty table or "no members")
// fetch settles.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { resolve } from "node:path";
// Member rows use Radix tooltips.
import { TooltipProvider } from "../components/ui/tooltip";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

vi.mock("../session/SessionProvider", () => ({
  useSession: () => ({ token: "tok", sub: "user:admin-1", tenantId: "tenant-1" }),
}));

vi.mock("../data/queries", () => ({
  useBillingStatus: () => ({ data: undefined }),
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useMemberIdentitiesEnabled: () => ({ data: false }),
  useBillingUsage: () => ({ data: { seats: null }, isError: false, refetch: vi.fn() }),
  useRoles: () => ({ data: { custom: [] }, isError: false }),
  useRoleAssignments: () => ({ data: [], isError: false }),
  useAssignRole: () => ({ isPending: false, mutate: vi.fn() }),
  useAssignTenantTier: () => ({ isPending: false, mutate: vi.fn() }),
  useUnassignRole: () => ({ mutateAsync: vi.fn() }),
  useTenantGroupNames: () => ({ data: [] }),
  useGroupSources: () => ({ data: { available: true }, isError: false }),
  useTenantRoleDefaults: () => ({ data: { member: undefined } }),
  useSeatsPreview: () => ({ isPending: false, mutate: vi.fn() }),
  useChangeSeats: () => ({ isPending: false, mutate: vi.fn() }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }),
}));

// listMembers stays pending until the test resolves it, while listInvites resolves immediately.
let resolveMembers: ((v: { members: { sub: string; role: string }[]; nextCursor: string | null }) => void) | null = null;
const listMembersMock = vi.fn(
  (_token: string, _opts?: { q?: string; cursor?: string | null }) => new Promise((res) => { resolveMembers = res; }),
);

vi.mock("../data/membersApi", async () => {
  const actual = await vi.importActual<typeof import("../data/membersApi")>("../data/membersApi");
  return {
    ...actual,
    listMembers: (token: string, opts?: { q?: string; cursor?: string | null }) => listMembersMock(token, opts),
    listInvites: vi.fn(async () => []),
    createInvite: vi.fn(),
    revokeInvite: vi.fn(),
    reissueInvite: vi.fn(),
    changeRole: vi.fn(),
    removeMember: vi.fn(),
    eraseMemberAnalytics: vi.fn(),
    enablePassword: vi.fn(),
    removePassword: vi.fn(),
    resetFactors: vi.fn(),
    suspendMember: vi.fn(),
    reactivateMember: vi.fn(),
  };
});

vi.mock("./GranteeRoleForm", () => ({ GranteeRoleForm: () => null }));
vi.mock("./AdminOrphanDraftsTab", () => ({ OrphanDraftsSection: () => null }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { MembersPage } = await import("./MembersPage");

let host: HTMLDivElement;
let root: Root;

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(TooltipProvider, null, createElement(MembersPage))); });
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  resolveMembers = null;
  listMembersMock.mockClear();
});

describe("MembersPage initial loading", () => {
  it("renders no table or empty state while the first fetch is pending", async () => {
    await render();
    expect(host.querySelector("table"), "no table while loading").toBeNull();
    expect(host.querySelector('[data-testid="members-empty"]'), "no empty state while loading").toBeNull();
  });

  it("shows the empty state once the fetch returns no members", async () => {
    await render();
    await act(async () => {
      resolveMembers!({ members: [], nextCursor: null });
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="members-empty"]'), "empty state shown").not.toBeNull();
    expect(host.querySelector("table"), "table rendered").not.toBeNull();
  });

  it("renders member rows once the fetch returns members", async () => {
    await render();
    await act(async () => {
      resolveMembers!({ members: [{ sub: "u:alice", role: "member" }], nextCursor: null });
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    });
    expect(host.querySelectorAll('[data-testid="member-name"]').length, "member row rendered").toBeGreaterThan(0);
    expect(host.querySelector('[data-testid="members-empty"]')).toBeNull();
    expect(host.querySelector('[data-testid="members-skeleton"]')).toBeNull();
  });
});
