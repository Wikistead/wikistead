// @vitest-environment happy-dom
// The Members page shows group controls only when the workspace has a group source, a group already
// holds a role, or the source check failed. This is display only, and the server authorizes group grants.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

let assignments: unknown[] = [];
let sources: { data?: { available: boolean } | null; isError: boolean } = { data: { available: true }, isError: false };
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, v?: Record<string, unknown>) => (v && "count" in v ? `${k}:${v.count}` : k), i18n: { language: "en" } }),
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok", sub: "admin-1", tenantId: "tenant-1" }) }));

vi.mock("../data/queries", () => ({
  useBillingStatus: () => ({ data: undefined }),
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useMemberIdentitiesEnabled: () => ({ data: false }),
  useBillingUsage: () => ({ data: { seats: null } }),
  useRoles: () => ({ data: { custom: [] } }),
  useRoleAssignments: () => ({ data: assignments }),
  useAssignRole: () => ({ isPending: false, mutate: vi.fn() }),
  useAssignTenantTier: () => ({ isPending: false, mutate: vi.fn() }),
  useUnassignRole: () => ({ mutateAsync: vi.fn() }),
  useTenantGroupNames: () => ({ data: [] }),
  useGroupSources: () => sources,
  useTenantRoleDefaults: () => ({ data: { member: undefined } }),
}));

const draftCountMock = vi.fn(async (_token: string, sub: string) => {
  if (sub === "u-fails") throw new Error("count failed");
  return sub === "u-drafts" ? 3 : 0;
});
const MEMBERS = [
  { sub: "u-drafts", displayName: "Has Drafts", email: "d@x.test", pictureUrl: null, role: "member", createdAt: "2026-01-01T00:00:00Z" },
  { sub: "u-plain", displayName: "No Drafts", email: "n@x.test", pictureUrl: null, role: "member", createdAt: "2026-01-02T00:00:00Z" },
  { sub: "u-fails", displayName: "Count Fails", email: "f@x.test", pictureUrl: null, role: "member", createdAt: "2026-01-03T00:00:00Z" },
];
const INVITES = [{ id: "inv-1", email: "pending@x.test", role: "admin", invitedBy: "admin-1", expiresAt: "2099-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z" }];
vi.mock("../data/membersApi", async () => ({
  ...(await vi.importActual<typeof import("../data/membersApi")>("../data/membersApi")),
  listMembers: vi.fn(async () => ({ members: MEMBERS, nextCursor: null })),
  listInvites: vi.fn(async () => INVITES),
  removeMember: vi.fn(async () => {}),
  // the audited count the removal confirmation asks for when it opens
  getOrphanableDraftCount: draftCountMock,
}));

vi.mock("./GranteeRoleForm", () => ({ GranteeRoleForm: (p: { types: readonly string[] }) => createElement("div", { "data-testid": "grantee-form-stub", "data-types": p.types.join(",") }) }));
vi.mock("./AdminOrphanDraftsTab", () => ({ OrphanDraftsSection: () => null }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
// RoleTip needs the app-root tooltip provider. The stub keeps the capabilities it was given
vi.mock("../ui/RoleTip", async () => ({
  ...(await vi.importActual<typeof import("../ui/RoleTip")>("../ui/RoleTip")),
  RoleTip: ({ children, roleCapabilities }: { children: unknown; roleCapabilities?: readonly string[] | null }) =>
    createElement("span", { "data-testid": "role-tip", "data-caps": (roleCapabilities ?? []).join(",") }, children as never),
}));

const { MembersPage } = await import("./MembersPage");
const { TooltipProvider } = await import("../components/ui/tooltip"); // member rows draw status marks in a Radix Tooltip
const { TENANT_TIER_CAPS } = await import("./role-nouns");

let host: HTMLDivElement | null = null;
let root: Root | null = null;
async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host!); root.render(createElement(TooltipProvider, null, createElement(MembersPage))); });
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); });
const segment = () => document.querySelector('[data-testid="members-segment-groups"]');
const grantTypes = async () => {
  await act(async () => { (document.querySelector('[data-testid="tenant-grant-open"]') as HTMLButtonElement).click(); });
  return document.querySelector('[data-testid="grantee-form-stub"]')?.getAttribute("data-types");
};

describe("Members page group controls", () => {
  it("are hidden with no group source and no group role", async () => {
    sources = { data: { available: false }, isError: false };
    assignments = [];
    await render();
    expect(segment()).toBeNull();
    expect(await grantTypes()).toBe("user");
  });
  it("are shown when a group source exists", async () => {
    sources = { data: { available: true }, isError: false };
    assignments = [];
    await render();
    expect(segment()).not.toBeNull();
    expect(await grantTypes()).toBe("user,group");
  });
  it("are shown when a group already holds a role", async () => {
    sources = { data: { available: false }, isError: false };
    assignments = [{ id: "as-1", roleId: null, roleName: "admin", builtin: "admin", principal: "group:g1", groupName: "Platform" }];
    await render();
    expect(segment()).not.toBeNull();
  });
  it("are shown when the source check fails", async () => {
    sources = { data: null, isError: true };
    assignments = [];
    await render();
    expect(segment()).not.toBeNull();
  });
  it("are hidden while the source check is loading", async () => {
    sources = { data: undefined, isError: false };
    assignments = [];
    await render();
    expect(segment()).toBeNull();
  });
});
