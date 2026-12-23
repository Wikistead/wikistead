// @vitest-environment happy-dom
// An invite failure renders as a NoticeBand with an id, so the invite-email field can reference it:
// the field's `aria-describedby` resolves to the live band and `aria-invalid` follows it.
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

const createInviteMock = vi.fn(async () => { throw new Error("boom"); });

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

/** Every element the field's aria-describedby resolves to (the hint is always one of them). */
function resolvedDescriptions(input: HTMLElement): Element[] {
  const ids = (input.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
  return ids.map((id) => document.getElementById(id)).filter((e): e is HTMLElement => e !== null);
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

describe("Invite email field error state", () => {
  it("is described only by its hint and not invalid before a failure", async () => {
    const el = await render();
    const email = await openInvite();
    const described = resolvedDescriptions(email);
    expect(described.length, "the hint is described").toBe(1);
    expect(described.some((e) => e.getAttribute("data-testid") === "invite-error")).toBe(false);
    expect(email.getAttribute("aria-invalid")).not.toBe("true");
  });

  it("references the error band and is marked invalid after a failure", async () => {
    const el = await render();
    const email = await openInvite();
    await act(async () => { typeInto(email, "already@example.test"); });

    const sendButton = document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement;
    await act(async () => { sendButton.click(); });

    const band = document.querySelector('[data-testid="invite-error"]') as HTMLElement;
    expect(band, "error band rendered").not.toBeNull();
    expect(band.id, "band has an id").toBeTruthy();
    expect(resolvedDescriptions(email), "aria-describedby includes the band").toContain(band);
    expect(email.getAttribute("aria-invalid")).toBe("true");
  });
});
