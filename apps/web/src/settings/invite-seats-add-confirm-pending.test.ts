// @vitest-environment happy-dom
// The seat top-up confirm button disables while its invite request is in flight, so a second click
// cannot send a second invite. Renders MembersPage on the short-on-seats path with a pending request.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

vi.mock("../session/SessionProvider", () => ({
  useSession: () => ({ token: "tok", sub: "user:admin-1", tenantId: "tenant-1" }),
}));

// 5 active + 1 new > 5 seats, so the top-up panel renders instead of the plain button.
vi.mock("../data/queries", () => ({
  useBillingStatus: () => ({ data: undefined }),
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useMemberIdentitiesEnabled: () => ({ data: false }),
  useBillingUsage: () => ({ data: { seats: { billableMemberCount: 5, seatQuantity: 5 } } }),
  useRoles: () => ({ data: { custom: [] } }),
  useRoleAssignments: () => ({ data: [] }),
  useAssignRole: () => ({ isPending: false, mutate: vi.fn() }),
  useAssignTenantTier: () => ({ isPending: false, mutate: vi.fn() }),
  useUnassignRole: () => ({ mutateAsync: vi.fn() }),
  useTenantGroupNames: () => ({ data: [] }),
  useGroupSources: () => ({ data: { available: true }, isError: false }),
  useTenantRoleDefaults: () => ({ data: { member: undefined } }),
  useSeatsPreview: () => ({
    isPending: false,
    mutate: (arg: { quantity: number }, opts: { onSuccess?: (r: unknown) => void }) => opts.onSuccess?.({
      quantity: arg.quantity, previousQuantity: arg.quantity - 1, activeMemberCount: arg.quantity - 1, trial: false,
      immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
    }),
  }),
}));

let resolveInvite: ((v: unknown) => void) | null = null;
const createInviteMock = vi.fn(
  () => new Promise((resolve) => { resolveInvite = resolve as (v: unknown) => void; }),
);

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
  resolveInvite = null;
});

describe("seat top-up confirm button", () => {
  it("disables while pending and ignores a second click", async () => {
    const el = await render();

    const emailInput = await openInvite();
    await act(async () => { typeInto(emailInput, "someone@example.test"); });

    await act(async () => { (document.querySelector('[data-testid="invite-seats-add-start"]') as HTMLButtonElement).click(); });

    const confirmButton = document.querySelector('[data-testid="invite-seats-add-confirm"]') as HTMLButtonElement;
    expect(confirmButton, "confirm button renders after the preview").not.toBeNull();
    expect(confirmButton.disabled, "enabled before the click").toBe(false);
    expect(confirmButton.querySelector("svg"), "no spinner before the click").toBeNull();

    act(() => { confirmButton.click(); });

    expect(createInviteMock, "the click starts the request").toHaveBeenCalledTimes(1);
    expect(confirmButton.disabled, "disabled while the request is pending").toBe(true);
    expect(confirmButton.querySelector("svg"), "a spinner must show while the request is in flight").not.toBeNull();

    // happy-dom does not dispatch click on a disabled native button.
    act(() => { confirmButton.click(); });
    expect(createInviteMock, "no second invite while pending").toHaveBeenCalledTimes(1);

    await act(async () => { resolveInvite!({ inviteUrl: "https://example.test/invite?token=abc", emailed: true }); });

    // A successful send clears the email field, which closes the confirmation.
    expect(document.querySelector('[data-testid="invite-seats-add-confirm"]'), "confirmation closes after the send").toBeNull();
    // The composer closes too, and reopens empty.
    expect(document.querySelector('[data-testid="invite-dialog"]'), "the composer closes on success").toBeNull();
    await act(async () => { (document.querySelector('[data-testid="secret-dialog-done"]') as HTMLButtonElement).click(); });
    await openInvite();
    expect(document.querySelector('[data-testid="invite-seats-pending-email"]'), "reopens with no recipient").not.toBeNull();
  });
});
