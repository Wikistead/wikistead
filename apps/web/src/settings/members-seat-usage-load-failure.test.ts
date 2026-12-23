// @vitest-environment happy-dom
// A failed billing usage fetch must not be treated as "no billing": the invite composer shows a
// load-failed notice with retry instead of the plain invite button or the top-up panel.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync,} from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8"));
const copy = (key: string): string => lookup(en, key) as string;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string | string[], v?: Record<string, unknown>) => {
      const key = Array.isArray(k) ? (k.find((c) => copy(c) != null) ?? k[k.length - 1]!) : k;
      const resolved = copy(key) ?? key;
      return resolved.replace(/\{\{(\w+)\}\}/g, (_m, n) => String(v?.[n] ?? ""));
    },
    i18n: { language: "en" },
  }),
}));

vi.mock("../session/SessionProvider", () => ({
  useSession: () => ({ token: "tok", sub: "user:admin-1", tenantId: "tenant-1" }),
}));

let billingSeats: { billableMemberCount: number | null; seatQuantity: number | null } | null = null;
let usageIsError = false;
let usageRefetch: ReturnType<typeof vi.fn>;
const createInviteMock = vi.fn(async () => ({ inviteUrl: "https://example.test/invite?token=abc", emailed: true, seatWarning: false }));

vi.mock("../data/queries", () => ({
  useBillingStatus: () => ({ data: undefined }),
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useMemberIdentitiesEnabled: () => ({ data: false }),
  useBillingUsage: () => (usageIsError
    ? { data: undefined, isError: true, refetch: (...a: unknown[]) => usageRefetch(...a) }
    : { data: { seats: billingSeats }, isError: false, refetch: (...a: unknown[]) => usageRefetch(...a) }),
  useRoles: () => ({ data: { custom: [] } }),
  useRoleAssignments: () => ({ data: [] }),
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

vi.mock("../data/membersApi", async () => {
  const actual = await vi.importActual<typeof import("../data/membersApi")>("../data/membersApi");
  return {
    ...actual,
    listMembers: vi.fn(async () => ({ members: [], nextCursor: null })),
    listInvites: vi.fn(async () => []),
    createInvite: createInviteMock,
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

// The invite composer is a dialog opened from the members toolbar (portalled to the body).
async function openInvite(): Promise<void> {
  await act(async () => { (document.querySelector('[data-testid="invite-open"]') as HTMLButtonElement).click(); });
  if (!document.querySelector('[data-testid="invite-dialog"]')) throw new Error("the invite dialog did not open");
}

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(createElement(MembersPage)); });
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  createInviteMock.mockClear();
  billingSeats = null;
  usageIsError = false;
});

describe("MembersPage with a failed usage fetch", () => {
  it("shows the plain Send invite button when usage loads with seats to spare", async () => {
    billingSeats = { billableMemberCount: 1, seatQuantity: 5 };
    usageRefetch = vi.fn();
    await render();
    await openInvite();
    expect(document.querySelector('[data-testid="invite-send"]')?.textContent).toContain(copy("members.sendInvite"));
    expect(document.querySelector('[data-testid="members-seat-usage-failed"]')).toBeNull();
  });

  it("shows a retry notice instead of either invite path when usage fails", async () => {
    usageIsError = true;
    usageRefetch = vi.fn();
    await render();
    await openInvite();

    expect(document.querySelector('[data-testid="invite-send"]'), "no plain invite button").toBeNull();
    expect(document.querySelector('[data-testid="invite-seats-topup"]'), "no top-up panel").toBeNull();
    const retry = document.querySelector('[data-testid="members-seat-usage-failed-retry"]') as HTMLButtonElement;
    expect(retry, "retry button").toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(usageRefetch).toHaveBeenCalledTimes(1);
  });
});
