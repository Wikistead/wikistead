// @vitest-environment happy-dom
// MembersPage shows InviteSeatTopUp instead of the plain send button when seats are short, and its
// confirm calls the page's own invite creation with no billing call. Panel behaviour is covered in
// invite-seat-topup-preview.test.ts.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8"));
const copy = (key: string): string => lookup(en, key) as string;

vi.mock("react-i18next", () => ({
  // `src/i18n/index.ts` is imported transitively and calls `i18n.use(initReactI18next)` at module scope.
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string | string[], v?: Record<string, unknown>) => {
      const key = Array.isArray(k) ? (k.find((c) => copy(c) != null) ?? k[k.length - 1]!) : k;
      const count = v?.count as number | undefined;
      const suffixed = count != null ? `${key}_${count === 1 ? "one" : "other"}` : key;
      const resolved = copy(suffixed) ?? copy(key) ?? key;
      return resolved.replace(/\{\{(\w+)\}\}/g, (_m, n) => String(v?.[n] ?? ""));
    },
    i18n: { language: "en" },
  }),
}));

vi.mock("../session/SessionProvider", () => ({
  useSession: () => ({ token: "tok", sub: "user:admin-1", tenantId: "tenant-1" }),
}));

let billingSeats: { billableMemberCount: number | null; seatQuantity: number | null } | null = null;
let pendingInvites: { id: string; email: string | null; role: "admin" | "member"; invitedBy: string; expiresAt: string; createdAt: string }[] = [];
const createInviteMock = vi.fn(async () => ({ inviteUrl: "https://example.test/invite?token=abc", emailed: true, seatWarning: false }));

vi.mock("../data/queries", () => ({
  useBillingStatus: () => ({ data: undefined }),
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useMemberIdentitiesEnabled: () => ({ data: false }),
  useBillingUsage: () => ({ data: { seats: billingSeats } }),
  useRoles: () => ({ data: { custom: [] } }),
  useRoleAssignments: () => ({ data: [] }),
  useAssignRole: () => ({ isPending: false, mutate: vi.fn() }),
  useAssignTenantTier: () => ({ isPending: false, mutate: vi.fn() }),
  useUnassignRole: () => ({ mutateAsync: vi.fn() }),
  useTenantGroupNames: () => ({ data: [] }),
  useGroupSources: () => ({ data: { available: true }, isError: false }),
  useTenantRoleDefaults: () => ({ data: { member: undefined } }),
  // Used by the real InviteSeatTopUp. There is no `useChangeSeats` mock: the component does not use it.
  useSeatsPreview: () => ({
    isPending: false,
    mutate: (arg: { quantity: number }, opts: { onSuccess?: (r: unknown) => void }) => opts.onSuccess?.({
      quantity: arg.quantity, previousQuantity: arg.quantity - 1, activeMemberCount: arg.quantity - 1, trial: false,
      immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
    }),
  }),
}));

vi.mock("../data/membersApi", async () => {
  const actual = await vi.importActual<typeof import("../data/membersApi")>("../data/membersApi");
  return {
    ...actual,
    listMembers: vi.fn(async () => ({ members: [], nextCursor: null })),
    listInvites: vi.fn(async () => pendingInvites),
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
// RoleTip needs the app-root tooltip provider.
vi.mock("../ui/RoleTip", async () => ({
  ...(await vi.importActual<typeof import("../ui/RoleTip")>("../ui/RoleTip")),
  RoleTip: ({ children }: { children: unknown }) => children,
}));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { MembersPage } = await import("./MembersPage");

let host: HTMLDivElement;
let root: Root;

// React tracks controlled input values itself. Use the native setter so the input event registers.
const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
function typeInto(input: HTMLTextAreaElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
// The invite composer is a dialog opened from the members toolbar (portalled to the body).
async function openInvite(): Promise<HTMLTextAreaElement> {
  await act(async () => { (document.querySelector('[data-testid="invite-open"]') as HTMLButtonElement).click(); });
  const box = document.querySelector('[data-testid="invite-emails"]') as HTMLTextAreaElement | null;
  if (!box) throw new Error("the invite dialog did not open");
  return box;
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
  pendingInvites = [];
});

describe("MembersPage invite and seat preview wiring", () => {
  it("shows the plain send button when seats are available", async () => {
    billingSeats = { billableMemberCount: 1, seatQuantity: 5 };
    const el = await render();

    const emailInput = await openInvite();
    act(() => { typeInto(emailInput, "new@example.test"); });

    expect(document.querySelector('[data-testid="invite-send"]')?.textContent).toContain(copy("members.sendInvite"));
    expect(document.querySelector('[data-testid="invite-seats-topup"]')).toBeNull();
  });

  it("shows the plain send button when billing is not configured", async () => {
    billingSeats = null;
    await render();
    await openInvite();
    expect(document.querySelector('[data-testid="invite-send"]')?.textContent).toContain(copy("members.sendInvite"));
    expect(document.querySelector('[data-testid="invite-seats-topup"]')).toBeNull();
  });

  it("replaces the send button with the seat panel when short, and confirm creates the invite", async () => {
    billingSeats = { billableMemberCount: 5, seatQuantity: 5 }; // 5 active + 0 pending + 1 new > 5 seats
    await render();
    const emailInput = await openInvite();

    // With no email yet the panel still renders and reports the shortfall.
    expect(document.querySelector('[data-testid="invite-seats-topup"]'), "the panel mounts even before an email is typed").toBeTruthy();
    expect(document.querySelector('[data-testid="invite-seats-pending-email"]'), "and says a seat is short before an email is typed").toBeTruthy();

    await act(async () => { typeInto(emailInput, "short@example.test"); });

    expect(document.querySelector('[data-testid="invite-seats-topup"]'), "the top-up panel must appear").toBeTruthy();
    const plainButtons = Array.from(document.querySelectorAll("button")).filter((b) => b.textContent === copy("members.sendInvite"));
    expect(plainButtons, "the plain Send invite button must not coexist with the top-up panel").toHaveLength(0);

    await act(async () => { (document.querySelector('[data-testid="invite-seats-add-start"]') as HTMLButtonElement).click(); });
    expect(createInviteMock, "opening the confirmation must not create the invite").not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="invite-seats-needed"]'), "the confirmation with the amount must now be open").toBeTruthy();

    await act(async () => { (document.querySelector('[data-testid="invite-seats-add-confirm"]') as HTMLButtonElement).click(); });

    expect(createInviteMock, "confirm creates the typed invite").toHaveBeenCalledWith(
      "tok", expect.objectContaining({ email: "short@example.test" }),
    );
  });

  it("shows the pending-invites seat notice when pending invites exceed the seats", async () => {
    billingSeats = { billableMemberCount: 5, seatQuantity: 5 }; // 5 active + 1 pending = 6 > 5 seats
    pendingInvites = [{ id: "inv-1", email: "a@example.test", role: "member", invitedBy: "admin-1", expiresAt: "2099-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z" }];
    await render();
    await act(async () => { (document.querySelector('[data-testid="members-segment-invites"]') as HTMLButtonElement).click(); });

    const notice = document.querySelector('[data-testid="pending-invites-seat-notice"]');
    expect(notice, "the pending-seat notice renders").toBeTruthy();
    expect(notice!.textContent).toContain(copy("members.pendingInvitesSeatNoticeTitle"));
  });

  it("hides the pending-invites seat notice when nothing is pending", async () => {
    billingSeats = { billableMemberCount: 5, seatQuantity: 5 };
    pendingInvites = [];
    await render();
    await act(async () => { (document.querySelector('[data-testid="members-segment-invites"]') as HTMLButtonElement).click(); });
    expect(document.querySelector('[data-testid="pending-invites-seat-notice"]')).toBeNull();
  });

  it("cancelling the seat confirmation keeps the typed address list", async () => {
    billingSeats = { billableMemberCount: 5, seatQuantity: 5 };
    await render();
    const emailInput = await openInvite();
    await act(async () => { typeInto(emailInput, "a@example.test\nb@example.test"); });
    await act(async () => { (document.querySelector('[data-testid="invite-seats-add-start"]') as HTMLButtonElement).click(); });
    await act(async () => { (document.querySelector('[data-testid="invite-seats-add-cancel"]') as HTMLButtonElement).click(); });
    expect((document.querySelector('[data-testid="invite-emails"]') as HTMLTextAreaElement).value).toBe("a@example.test\nb@example.test");
    expect(document.querySelector('[data-testid="invite-seats-needed"]'), "the confirmation itself closed").toBeNull();
    expect(createInviteMock).not.toHaveBeenCalled();
  });

  it("counts every address in the shortfall and invites all of them on confirm", async () => {
    billingSeats = { billableMemberCount: 5, seatQuantity: 6 }; // 5 active + 0 pending + 3 new = 8 > 6 seats
    await render();
    const emailInput = await openInvite();
    await act(async () => { typeInto(emailInput, "a@example.test, b@example.test\nc@example.test"); });

    const start = document.querySelector('[data-testid="invite-seats-start"]');
    expect(start?.textContent, "two seats short for three people, not one for one").toContain("You need 2 more seats to invite these 3 people.");

    await act(async () => { (document.querySelector('[data-testid="invite-seats-add-start"]') as HTMLButtonElement).click(); });
    expect(document.querySelector('[data-testid="invite-seats-amount"]')?.textContent).toContain("Each person adds 1 seat");
    await act(async () => { (document.querySelector('[data-testid="invite-seats-add-confirm"]') as HTMLButtonElement).click(); });

    expect(createInviteMock).toHaveBeenCalledTimes(3);
    expect(createInviteMock.mock.calls.map((c) => (c as unknown[])[1])).toEqual([
      expect.objectContaining({ email: "a@example.test" }),
      expect.objectContaining({ email: "b@example.test" }),
      expect.objectContaining({ email: "c@example.test" }),
    ]);
  });
});
