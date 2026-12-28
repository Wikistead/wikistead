// @vitest-environment happy-dom
// The "Send invite" button disables while its request is in flight (so a double click cannot send
// twice) and re-enables once it settles. `createInvite` stays pending until the test resolves it.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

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
  // No billing: the plain send button renders.
  useBillingUsage: () => ({ data: { seats: null } }),
  useRoles: () => ({ data: { custom: [] } }),
  useRoleAssignments: () => ({ data: [] }),
  useAssignRole: () => ({ isPending: false, mutate: vi.fn() }),
  useAssignTenantTier: () => ({ isPending: false, mutate: vi.fn() }),
  useUnassignRole: () => ({ mutateAsync: vi.fn() }),
  useTenantGroupNames: () => ({ data: [] }),
  useGroupSources: () => ({ data: { available: true }, isError: false }),
  useTenantRoleDefaults: () => ({ data: { member: undefined } }),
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

// Whether the server can send mail. Off by default, so the cases above run with mail configured.
const mail = vi.hoisted(() => ({ off: false }));
vi.mock("../data/mail-delivery", async () => {
  const { mailFor } = await import("../data/mail-claims");
  return { useMail: () => mailFor(mail.off) };
});
const { MembersPage } = await import("./MembersPage");
const { TooltipProvider } = await import("../components/ui/tooltip");

let host: HTMLDivElement;
let root: Root;

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
function typeInto(input: HTMLTextAreaElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
// The invite dialog is opened from the members toolbar and portalled to the body.
async function openInvite(): Promise<HTMLTextAreaElement> {
  await act(async () => { (document.querySelector('[data-testid="invite-open"]') as HTMLButtonElement).click(); });
  const box = document.querySelector('[data-testid="invite-emails"]') as HTMLTextAreaElement | null;
  if (!box) throw new Error("the invite dialog did not open");
  return box;
}

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(createElement(TooltipProvider, null, createElement(MembersPage))); });
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  createInviteMock.mockClear();
  resolveInvite = null;
});

describe("the invite-send button disables while its request is in flight", () => {
  it("disables on click and re-enables once the invite call settles", async () => {
    await render();

    const emailInput = await openInvite();
    await act(async () => { typeInto(emailInput, "someone@example.test"); });

    const sendButton = document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement;
    expect(sendButton, "the send button renders without billing").not.toBeNull();
    expect(sendButton.disabled, "a filled-in address leaves the button enabled").toBe(false);

    act(() => { sendButton.click(); });

    expect(createInviteMock, "the click starts the invite request").toHaveBeenCalledTimes(1);
    expect(sendButton.disabled, "the button disables while the request is pending").toBe(true);

    // happy-dom does not dispatch click on a disabled native button.
    act(() => { sendButton.click(); });
    expect(createInviteMock, "a click while pending sends nothing").toHaveBeenCalledTimes(1);

    await act(async () => { resolveInvite!({ inviteUrl: "https://example.test/invite?token=abc", emailed: true }); });

    // A successful single-address send closes the dialog and opens the link dialog.
    expect(document.querySelector('[data-testid="invite-dialog"]'), "the composer closes on success").toBeNull();
    expect(document.querySelector('[data-testid="invite-link-dialog"]'), "the link dialog opens").not.toBeNull();
    // The dialog stays mounted across opens, so reopening checks that the in-flight flag was cleared.
    await act(async () => { (document.querySelector('[data-testid="secret-dialog-done"]') as HTMLButtonElement).click(); });
    const again = await openInvite();
    await act(async () => { typeInto(again, "another@example.test"); });
    const sendAgain = document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement;
    expect(sendAgain.disabled, "the button re-enables after the request settles").toBe(false);
  });
});

describe("a pending invite on a server that sends no mail", () => {
  afterEach(() => { mail.off = false; });
  const pending = [{ id: "i1", email: "a@example.test", role: "member", expiresAt: "2027-01-10T00:00:00Z", createdAt: "2026-12-10T00:00:00Z", invitedBy: "u", lastEmailedAt: null, mailUndeliverable: false }];
  async function openInvites(mailOff: boolean) {
    mail.off = mailOff;
    const api = await import("../data/membersApi");
    vi.mocked(api.listInvites).mockResolvedValue(pending as never);
    await render();
    await act(async () => { (document.querySelector('[data-testid="members-segment-invites"]') as HTMLButtonElement).click(); });
  }
  const press = (id: string) => act(async () => { (document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).click(); });

  it.each([true, false])("offers to mail a new link only when mail works (mail off: %s)", async (mailOff) => {
    await openInvites(mailOff);
    await press("invite-link-open");
    expect(document.querySelector('[data-testid="invite-link-mint"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="invite-link-mint-mail"]') === null).toBe(mailOff);
  });

  it.each([true, false])("asks before revoking (mail off: %s)", async (mailOff) => {
    await openInvites(mailOff);
    await press("invite-revoke");
    expect(document.body.textContent).toContain("members.revokeConfirm");
  });
});
