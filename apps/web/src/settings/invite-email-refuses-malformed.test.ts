// @vitest-environment happy-dom
// The invite dialog rejects a malformed address before calling the API and explains why in the notice
// band referenced by the field's `aria-describedby`.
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

const createInviteMock = vi.fn(async (_token: string, _body: { email: string; role: "admin" | "member"; roleId?: string | null }) =>
  ({ inviteUrl: "https://example.test/invite?token=abc", emailed: true }));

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
});

describe("malformed invite addresses", () => {
  it("does not call createInvite for a bare word and explains why", async () => {
    const el = await render();
    const email = await openInvite();
    await act(async () => { typeInto(email, "abc"); });

    const sendButton = document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement;
    expect(sendButton.disabled, "send stays enabled so the click can explain the error").toBe(false);
    await act(async () => { sendButton.click(); });

    expect(createInviteMock, "no API call for a malformed address").not.toHaveBeenCalled();

    const band = document.querySelector('[data-testid="invite-error"]') as HTMLElement;
    expect(band, "error notice shown").not.toBeNull();
    expect(band.textContent).toContain("members.inviteEmailInvalid");
    expect(email.getAttribute("aria-describedby")?.split(" ")).toContain(band.id);
    expect(email.getAttribute("aria-invalid")).toBe("true");
  });

  it("sends a well-formed address to createInvite", async () => {
    const el = await render();
    const email = await openInvite();
    await act(async () => { typeInto(email, "person@example.test"); });

    const sendButton = document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement;
    await act(async () => { sendButton.click(); });

    expect(createInviteMock).toHaveBeenCalledTimes(1);
    expect(createInviteMock.mock.calls[0]?.[1]).toMatchObject({ email: "person@example.test" });
  });
});
