// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({
  useEntitlements: () => ({ data: undefined }), useSeatsPreview: () => ({ isPending: false, mutate: vi.fn() }) }));

import { ApiError } from "../data/apiClient";

let outcome: unknown = null;
const createInviteMock = vi.fn(async () => {
  if (outcome instanceof Error) throw outcome;
  return { inviteUrl: "https://example.test/invite?t=1", emailed: true };
});
vi.mock("../data/membersApi", async () => ({
  ...(await vi.importActual<typeof import("../data/membersApi")>("../data/membersApi")),
  createInvite: createInviteMock,
}));

const { InviteDialog } = await import("./InviteDialog");

const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function open() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host!);
    root.render(createElement(InviteDialog, {
      open: true, onClose: () => {}, roleOptions: [{ value: "tier:member", label: "member" }], tenantCustomRoles: [],
      token: "tok", seats: null, seatsUnknown: false, onRetrySeats: () => {}, pendingInvitesCount: 0, onSent: vi.fn(),
    }));
  });
  return document.querySelector('[data-testid="invite-emails"]') as HTMLTextAreaElement;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  createInviteMock.mockClear();
  outcome = null;
});

describe("Invite email required", () => {
  it("marks the field required and explains why", async () => {
    const box = await open();
    expect(box.getAttribute("aria-required")).toBe("true");
    const hint = document.getElementById(box.getAttribute("aria-describedby")!.split(" ")[0]!)!;
    expect(hint.textContent).toContain("members.inviteEmailWhy");
  });

  it("does not send an empty invite and says what is missing", async () => {
    const box = await open();
    const sendButton = document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement;
    expect(sendButton.disabled, "send disabled while empty").toBe(true);
    // Ctrl/Cmd+Enter submits the form even with the button off.
    await act(async () => { box.form!.requestSubmit(); });
    expect(createInviteMock).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="invite-error"]')?.textContent).toContain("members.inviteEmailRequired");
  });

  it("shows a specific message for invite_email_required", async () => {
    outcome = Object.assign(new ApiError(400, "/members/invites", "invite_email_required"), { code: "invite_email_required" });
    const box = await open();
    await act(async () => { setText.call(box, "a@x.test"); box.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { (document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement).click(); });
    expect(document.querySelector('[data-testid="invite-error"]')?.textContent).toContain("members.inviteEmailRequired");
  });

  it("does not suggest an address-less invite in the rate-limit message", () => {
    expect(en.members.inviteRateLimited).not.toMatch(/without an email/i);
    expect(ja.members.inviteRateLimited).not.toContain("メールアドレスなし");
    expect(en.members.inviteRateLimited).toContain(en.members.inviteLinkMint.toLowerCase());
  });
});
