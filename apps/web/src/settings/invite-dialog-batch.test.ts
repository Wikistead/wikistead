// @vitest-environment happy-dom
// Batch invites: addresses are split and de-duplicated, a malformed entry blocks the whole batch before
// sending, refusals are reported per address, and a spent mail budget stops the remaining sends.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseInviteAddresses, isPlausibleInviteEmail } from "./invite-email-format";
import { computeInviteSeatShortfall } from "./invite-seat-shortfall";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({ useSeatsPreview: () => ({ isPending: false, mutate: vi.fn() }) }));

import { ApiError } from "../data/apiClient";
const refuse = (code: string, status = 409) => Object.assign(new ApiError(status, "/members/invites", code), { code });

let outcomes: Record<string, unknown> = {};
const createInviteMock = vi.fn(async (_token: string, body: { email: string }) => {
  const o = outcomes[body.email];
  if (o instanceof Error) throw o;
  return { inviteUrl: `https://example.test/invite?for=${body.email}`, emailed: true };
});
vi.mock("../data/membersApi", async () => ({
  ...(await vi.importActual<typeof import("../data/membersApi")>("../data/membersApi")),
  createInvite: createInviteMock,
}));

// Whether the server can send mail. Off by default, so the cases above run with mail configured.
const mail = vi.hoisted(() => ({ off: false }));
vi.mock("../data/mail-delivery", async () => {
  const { mailFor } = await import("../data/mail-claims");
  return { useMail: () => mailFor(mail.off) };
});
const { InviteDialog } = await import("./InviteDialog");

const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
let host: HTMLDivElement | null = null;
let root: Root | null = null;
const onSent = vi.fn();

async function open() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host!);
    root.render(createElement(InviteDialog, {
      open: true, onClose: () => {}, roleOptions: [{ value: "tier:member", label: "member" }], tenantCustomRoles: [],
      token: "tok", seats: null, seatsUnknown: false, onRetrySeats: () => {}, pendingInvitesCount: 0, onSent,
    }));
  });
  return document.querySelector('[data-testid="invite-emails"]') as HTMLTextAreaElement;
}
async function type(box: HTMLTextAreaElement, value: string) {
  await act(async () => { setText.call(box, value); box.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function send() {
  await act(async () => { (document.querySelector('[data-testid="invite-send"]') as HTMLButtonElement).click(); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  createInviteMock.mockClear();
  onSent.mockClear();
  outcomes = {};
});

describe("parseInviteAddresses", () => {
  it("splits on separators, strips brackets and drops case-insensitive repeats", () => {
    expect(parseInviteAddresses(" a@x.test, B@x.test;\n<c@x.test>  a@X.test\n\n")).toEqual(["a@x.test", "B@x.test", "c@x.test"]);
    expect(parseInviteAddresses("   ")).toEqual([]);
  });
  it("leaves validation to the caller, so a malformed entry can be named", () => {
    const parsed = parseInviteAddresses("good@x.test, nope");
    expect(parsed).toEqual(["good@x.test", "nope"]);
    expect(parsed.filter((a) => !isPlausibleInviteEmail(a))).toEqual(["nope"]);
  });
});

describe("computeInviteSeatShortfall counts the whole batch", () => {
  it("counts every new invite in the batch", () => {
    expect(computeInviteSeatShortfall({ seatQuantity: 6, billableMemberCount: 5 }, 0, 3)).toEqual({ neededQuantity: 8, shortfall: 2 });
    expect(computeInviteSeatShortfall({ seatQuantity: 6, billableMemberCount: 5 }, 0)).toEqual({ neededQuantity: 6, shortfall: 0 });
    // Never fewer than one, even for an empty box.
    expect(computeInviteSeatShortfall({ seatQuantity: 5, billableMemberCount: 5 }, 0, 0)).toEqual({ neededQuantity: 6, shortfall: 1 });
  });
});

describe("the invite dialog sends a batch", () => {
  it("invites every distinct address once, in order, and hands all of them back", async () => {
    const box = await open();
    await type(box, "a@x.test, b@x.test\na@x.test");
    expect(document.querySelector('[data-testid="invite-send"]')?.textContent).toBe("members.sendInvites");
    await send();
    expect(createInviteMock.mock.calls.map((c) => c[1].email)).toEqual(["a@x.test", "b@x.test"]);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent.mock.calls[0]![0].map((s: { email: string }) => s.email)).toEqual(["a@x.test", "b@x.test"]);
    expect(onSent.mock.calls[0]![1]).toEqual({ closing: true });
  });

  it("blocks the whole batch on a malformed entry and names it", async () => {
    const box = await open();
    await type(box, "a@x.test, typo, b@x.test");
    await send();
    expect(createInviteMock, "nothing spends the mail budget").not.toHaveBeenCalled();
    const band = document.querySelector('[data-testid="invite-error"]')!;
    expect(band.textContent).toContain("members.inviteEmailInvalidSome");
    expect(box.getAttribute("aria-invalid")).toBe("true");
  });

  it("reports refusals per address and keeps only unsent addresses", async () => {
    outcomes["dup@x.test"] = refuse("already_member");
    const box = await open();
    await type(box, "ok@x.test\ndup@x.test");
    await send();
    expect(createInviteMock).toHaveBeenCalledTimes(2);
    const refused = document.querySelector('[data-testid="invite-refused"]')!;
    expect(refused.textContent).toContain("dup@x.test");
    expect(refused.textContent).toContain("members.inviteAlreadyMember");
    expect(refused.textContent).not.toContain("ok@x.test");
    expect((document.querySelector('[data-testid="invite-emails"]') as HTMLTextAreaElement).value).toBe("dup@x.test");
    // Successes are still reported, and the dialog stays open.
    expect(onSent.mock.calls[0]![0].map((s: { email: string }) => s.email)).toEqual(["ok@x.test"]);
    expect(onSent.mock.calls[0]![1]).toEqual({ closing: false });
  });

  it("stops on a spent mail budget and reports the remaining addresses", async () => {
    outcomes["b@x.test"] = refuse("invite_rate_limited", 429);
    const box = await open();
    await type(box, "a@x.test, b@x.test, c@x.test, d@x.test");
    await send();
    expect(createInviteMock.mock.calls.map((c) => c[1].email), "c and d not sent").toEqual(["a@x.test", "b@x.test"]);
    const refused = document.querySelector('[data-testid="invite-refused"]')!;
    for (const a of ["b@x.test", "c@x.test", "d@x.test"]) expect(refused.textContent).toContain(a);
    expect(refused.textContent).toContain("members.inviteRateLimited");
  });

  it("shows only the reason when a single address is refused", async () => {
    outcomes["solo@x.test"] = refuse("no_way_in", 400);
    const box = await open();
    await type(box, "solo@x.test");
    await send();
    const band = document.querySelector('[data-testid="invite-error"]')!;
    expect(band.textContent).toContain("members.inviteNoWayIn");
    expect(document.querySelector('[data-testid="invite-refused"]')).toBeNull();
    expect(onSent).not.toHaveBeenCalled();
  });
});

describe("the invite dialog on a server that sends no mail", () => {
  afterEach(() => { mail.off = false; });
  it("says so and offers to create, not send", async () => {
    mail.off = true;
    await open();
    const text = document.querySelector('[data-testid="invite-dialog"]')!.textContent!;
    expect(text).toContain("members.inviteDialogBodyNoMail");
    expect(text).toContain("members.inviteEmailWhyNoMail");
    expect(document.querySelector('[data-testid="invite-send"]')!.textContent).toBe("members.createInvite");
  });
  it("keeps the mail wording when mail is configured", async () => {
    await open();
    expect(document.querySelector('[data-testid="invite-send"]')!.textContent).toBe("members.sendInvite");
  });
});
