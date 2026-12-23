// @vitest-environment happy-dom
// Members page layout: toolbar dialogs, the kind filter, role tips on pending invitations, and the
// draft count shown when removing a member (fetched only when the confirmation opens).
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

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
  useRoleAssignments: () => ({ data: [{ id: "as-1", roleId: null, roleName: "admin", builtin: "admin", principal: "group:g1", groupName: "Platform" }] }),
  useAssignRole: () => ({ isPending: false, mutate: vi.fn() }),
  useAssignTenantTier: () => ({ isPending: false, mutate: vi.fn() }),
  useUnassignRole: () => ({ mutateAsync: vi.fn() }),
  useTenantGroupNames: () => ({ data: [] }),
  useGroupSources: () => ({ data: { available: true }, isError: false }),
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
  getOrphanableDraftCount: draftCountMock,
}));

vi.mock("./GranteeRoleForm", () => ({ GranteeRoleForm: () => createElement("div", { "data-testid": "grantee-form-stub" }) }));
vi.mock("./AdminOrphanDraftsTab", () => ({ OrphanDraftsSection: () => null }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
// Stub RoleTip (Radix needs the app-root provider) but expose the capabilities it was given.
vi.mock("../ui/RoleTip", async () => ({
  ...(await vi.importActual<typeof import("../ui/RoleTip")>("../ui/RoleTip")),
  RoleTip: ({ children, roleCapabilities }: { children: unknown; roleCapabilities?: readonly string[] | null }) =>
    createElement("span", { "data-testid": "role-tip", "data-caps": (roleCapabilities ?? []).join(",") }, children as never),
}));

const { MembersPage } = await import("./MembersPage");
const { TooltipProvider } = await import("../components/ui/tooltip");
const { TENANT_TIER_CAPS } = await import("./role-nouns");

let host: HTMLDivElement | null = null;
let root: Root | null = null;
async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host!); root.render(createElement(TooltipProvider, null, createElement(MembersPage))); });
  return host;
}
const click = async (testId: string) => {
  await act(async () => { (document.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click(); });
};
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

describe("toolbar dialogs", () => {
  it("opens the invite and grant forms in dialogs, not inline", async () => {
    await render();
    expect(document.querySelector('[data-testid="grantee-form-stub"]'), "grant form not inline").toBeNull();
    expect(document.querySelector('[data-testid="invite-emails"]'), "invite form not inline").toBeNull();
    await click("tenant-grant-open");
    expect(document.querySelector('[data-testid="tenant-grant-dialog"] [data-testid="grantee-form-stub"]')).not.toBeNull();
    await act(async () => { (document.querySelector('[data-testid="tenant-grant-dialog"] button[data-slot="dialog-close"], [data-testid="tenant-grant-dialog"] button') as HTMLButtonElement)?.click(); });
  });
});

describe("toolbar layout", () => {
  // From lg the row does not wrap and the search takes the remaining width. Below that it wraps.
  it("keeps one row from lg with a growing search", async () => {
    await render();
    const bar = document.querySelector('[data-testid="members-toolbar"]')!;
    expect(bar.className).toContain("flex-wrap");
    expect(bar.className).toContain("lg:flex-nowrap");
    const search = document.querySelector('[data-testid="members-filter"]')!;
    expect(search.className).toContain("sm:flex-1");
    expect(search.className, "full width on small screens").toContain("w-full");
    expect(search.className, "no fixed width").not.toContain("w-56");
    expect(document.querySelector('[data-testid="members-segments"]')!.className).toContain("flex-none");
    const actions = document.querySelector('[data-testid="invite-open"]')!.parentElement!;
    expect(actions.className).toContain("ml-auto");
    expect(actions.className).toContain("flex-none");
    expect(actions.contains(document.querySelector('[data-testid="tenant-grant-open"]'))).toBe(true);
  });
});

describe("kind filter", () => {
  it("filters one list by kind and shows invitations under Pending", async () => {
    await render();
    const names = () => Array.from(document.querySelectorAll('[data-testid="member-name"]')).map((e) => e.textContent);
    const groups = () => document.querySelectorAll('[data-testid="member-row-group"]').length;
    expect(document.querySelector('[data-testid="members-segment-all"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(names(), "All lists members").toEqual(["Count Fails", "Has Drafts", "No Drafts"]);
    expect(groups(), "All lists groups").toBe(1);
    expect(document.querySelector('[data-testid="invite-row"]'), "invitations hidden under All").toBeNull();

    await click("members-segment-members");
    expect(names()).toHaveLength(3);
    expect(groups()).toBe(0);

    await click("members-segment-groups");
    expect(names()).toHaveLength(0);
    expect(groups()).toBe(1);

    await click("members-segment-invites");
    expect(document.querySelector("table"), "Pending shows no table").toBeNull();
    expect(document.querySelectorAll('[data-testid="invite-row"]').length).toBe(1);
    expect(document.querySelector('[data-testid="members-segment-invites"]')!.textContent, "segment shows the count").toContain("1");
  });
});

describe("pending invitation role", () => {
  it("shows the admin tier with its capabilities", async () => {
    await render();
    await click("members-segment-invites");
    const tip = document.querySelector('[data-testid="invite-role-label"] [data-testid="role-tip"]')!;
    expect(tip.textContent).toBe("roleNames.admin");
    expect(tip.getAttribute("data-caps")).toBe(TENANT_TIER_CAPS.admin.join(","));
  });
});

describe("member removal draft count", () => {
  const removeVia = async (name: string) => {
    const row = Array.from(document.querySelectorAll("tr")).find((r) => r.textContent?.includes(name))!;
    const trigger = row.querySelector('[data-testid="member-actions-trigger"]') as HTMLElement;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger.click();
    });
    const item = document.querySelector('[data-testid="member-remove"]') as HTMLElement;
    await act(async () => { item.click(); });
  };
  const warning = () => document.querySelector('[data-testid="members-confirm-warning"]')?.textContent ?? null;
  afterEach(() => { draftCountMock.mockClear(); });

  it("fetches the count when the confirmation opens and shows it", async () => {
    await render();
    expect(draftCountMock, "not fetched before removal starts").not.toHaveBeenCalled();
    await removeVia("Has Drafts");
    expect(draftCountMock).toHaveBeenCalledTimes(1);
    expect(draftCountMock).toHaveBeenCalledWith("tok", "u-drafts");
    expect(warning()).toBe("members.removeOrphanableDrafts:3");
  });

  it("shows no line for zero drafts", async () => {
    await render();
    await removeVia("No Drafts");
    expect(document.querySelector('[data-testid="confirm-dialog"]'), "confirmation opened").not.toBeNull();
    expect(warning()).toBeNull();
  });

  it("falls back to the static note when the count fails", async () => {
    await render();
    await removeVia("Count Fails");
    expect(document.querySelector('[data-testid="members-confirm"]'), "confirmation is usable").not.toBeNull();
    expect(warning()).toBe("members.removeDraftsNote");
  });
});
