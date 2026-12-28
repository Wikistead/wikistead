// @vitest-environment happy-dom
// Workspace invite links: settings validation, the dialog, confirmations, the landing page's password
// sign-up, approval requests, locale coverage, and the SCIM-enabled state.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LANGS } from "../i18n";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k} ${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
}));

const LINK = {
  id: "l1", url: "https://acme.example.test/invite?token=wil_abc", state: "expired" as const, createdAt: "2026-12-01T00:00:00Z",
  createdBy: "dev-user", expiresAt: "2026-12-02T00:00:00Z", maxUses: 10, useCount: 3, allowedDomains: ["company.test"],
  seatRefusals: 2, lastSeatRefusalAt: "2026-12-20T00:00:00Z", requireApproval: false,
};
const STATE = {
  link: LINK,
  joins: [
    { sub: "a", name: "Ana", email: "ana@company.test", joinedAt: "2026-12-10T00:00:00Z", viaCurrentLink: true, stillMember: true },
    { sub: "b", name: null, email: "bo@company.test", joinedAt: "2026-12-09T00:00:00Z", viaCurrentLink: false, stillMember: false },
  ],
  doors: { password: true, connections: 1 },
  scimManaged: false,
  pendingRequests: 0,
  choices: { expiryDays: [1, 7, 30, 90], defaultExpiryDays: 30, maxUsesCap: 10000, maxDomains: 20, requestTtlDays: 30 },
};
const REQUESTS = {
  total: 2,
  requests: [
    { id: "r1", email: "ana@company.test", name: "Ana", requestedAt: "2026-12-10T00:00:00Z", expiresAt: "2027-01-09T00:00:00Z", viaCurrentLink: true, lastRefusal: null, lastRefusalAt: null },
    { id: "r2", email: "bo@company.test", name: null, requestedAt: "2026-12-11T00:00:00Z", expiresAt: "2027-01-10T00:00:00Z", viaCurrentLink: false, lastRefusal: "seat_limit", lastRefusalAt: "2026-12-12T00:00:00Z" },
  ],
};
const listRequestsMock = vi.fn(async () => REQUESTS);
const approveMock = vi.fn(async (_t: string, _id: string) => {});
const denyMock = vi.fn(async (_t: string, _id: string) => {});
const notifyError = vi.fn();
const notifySuccess = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { error: notifyError, success: notifySuccess, info: vi.fn() } }));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead" }));
vi.mock("../data/queries", async () => ({
  ...(await vi.importActual<typeof import("../data/queries")>("../data/queries")),
  useInviteDoors: () => ({ data: undefined, isSuccess: false, isError: false, refetch: vi.fn() }),
  useBranding: () => ({ data: undefined }),
}));
const mail = vi.hoisted(() => ({ off: false }));
vi.mock("../data/mail-delivery", async () => {
  const { mailFor } = await import("../data/mail-claims");
  return { useMail: () => mailFor(mail.off) };
});
vi.mock("../app/LoginScreen", async () => ({
  ...(await vi.importActual<typeof import("../app/LoginScreen")>("../app/LoginScreen")),
  useLoginOptions: () => ({ status: "success", methods: [], canonicalOrigin: null, accountHomeUrl: null, mailOff: mail.off }),
}));
const getInviteLinkMock = vi.fn(async () => STATE);
const createInviteLinkMock = vi.fn(async () => ({ link: { ...LINK, id: "l2", state: "live" as const }, regenerated: true }));
const updateInviteLinkMock = vi.fn(async () => ({ link: LINK }));
const disableInviteLinkMock = vi.fn(async () => {});
vi.mock("../data/membersApi", async () => ({
  ...(await vi.importActual<typeof import("../data/membersApi")>("../data/membersApi")),
  getInviteLink: getInviteLinkMock, createInviteLink: createInviteLinkMock, updateInviteLink: updateInviteLinkMock, disableInviteLink: disableInviteLinkMock,
  listInviteLinkRequests: listRequestsMock, approveInviteLinkRequest: approveMock, denyInviteLinkRequest: denyMock,
}));

const { InviteLinkDialog, settingsFromDraft, useInviteLinkState } = await import("./InviteLinkDialog");
// The members page owns the dialog state. This mirrors that wiring without the page.
function Harness() {
  const state = useInviteLinkState("tok", true);
  return createElement(InviteLinkDialog, { open: true, onClose: () => {}, token: "tok", state });
}
const { SetPasswordForm } = await import("../app/SetPasswordForm");
const { InviteLinkRequests } = await import("./InviteLinkRequests");
const { InviteLanding } = await import("../app/InviteLanding");
const { ApiError } = await import("../data/apiClient");

let host: HTMLDivElement | null = null;
let root: Root | null = null;
const $ = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function mount(el: React.ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host!); root.render(el); });
  await settle(); await settle();
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  getInviteLinkMock.mockImplementation(async () => STATE);
  vi.unstubAllGlobals();
});

describe("Invite link settings validation", () => {
  it("treats an empty use limit as none and rejects invalid ones", () => {
    expect(settingsFromDraft({ expiry: "30", maxUses: "", domains: ["@Company.TEST"] }, 10000, { includeExpiry: true }))
      .toEqual({ ok: true, body: { maxUses: null, allowedDomains: ["company.test"], expiresInDays: 30 } });
    expect(settingsFromDraft({ expiry: "never", maxUses: "5", domains: [] }, 10000, { includeExpiry: true }))
      .toEqual({ ok: true, body: { maxUses: 5, allowedDomains: [], expiresInDays: null } });
    expect(settingsFromDraft({ expiry: "30", maxUses: "2.5", domains: [] }, 10000, { includeExpiry: false })).toEqual({ ok: false, error: "maxUses" });
    expect(settingsFromDraft({ expiry: "30", maxUses: "0", domains: [] }, 10000, { includeExpiry: false })).toEqual({ ok: false, error: "maxUses" });
    expect(settingsFromDraft({ expiry: "30", maxUses: "10001", domains: [] }, 10000, { includeExpiry: false })).toEqual({ ok: false, error: "maxUses" });
    // Expiry is sent only when changed, so re-saving does not extend it.
    expect(settingsFromDraft({ expiry: "30", maxUses: "", domains: [] }, 10000, { includeExpiry: false }))
      .toEqual({ ok: true, body: { maxUses: null, allowedDomains: [] } });
  });
});

describe("Invite link dialog", () => {
  it("shows the link, its status, seat refusals and who joined", async () => {
    await mount(createElement(Harness));
    expect(($("invite-link-url") as HTMLInputElement).value).toBe(LINK.url);
    expect($("invite-link-expired")?.textContent).toContain("inviteLink.expired");
    expect($("invite-link-status")?.textContent).toContain("inviteLink.usageOf");
    expect($("invite-link-seat-refusals")?.textContent).toContain("inviteLink.seatRefusals");
    const joins = document.querySelectorAll('[data-testid="invite-link-join"]');
    expect(joins).toHaveLength(2);
    expect(joins[1]!.textContent).toContain("inviteLink.joinedPrevious");
    expect(joins[1]!.textContent).toContain("inviteLink.joinedRemoved");
  });

  it("confirms before regenerating, sending no settings", async () => {
    await mount(createElement(Harness));
    await act(async () => { $("invite-link-regenerate")!.click(); });
    expect(createInviteLinkMock).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("inviteLink.regenerateBody");
    await act(async () => { $("invite-link-regenerate-confirm")!.click(); });
    await settle();
    expect(createInviteLinkMock).toHaveBeenCalledWith("tok", {});
  });

  it("confirms before turning the link off", async () => {
    await mount(createElement(Harness));
    await act(async () => { $("invite-link-disable")!.click(); });
    expect(disableInviteLinkMock).not.toHaveBeenCalled();
    await act(async () => { $("invite-link-disable-confirm")!.click(); });
    await settle();
    expect(disableInviteLinkMock).toHaveBeenCalledWith("tok");
  });

  it("shows a load failure rather than an empty state", async () => {
    getInviteLinkMock.mockImplementation(async () => { throw new Error("network"); });
    await mount(createElement(Harness));
    expect($("invite-link-load-failed")).not.toBeNull();
    expect($("invite-link-none")).toBeNull();
    expect($("invite-link-no-way-in")).toBeNull();
    expect(document.body.textContent).not.toContain("inviteLink.joinsEmpty");
  });

  it("explains when no sign-in method can accept a link and offers no create button", async () => {
    getInviteLinkMock.mockImplementation(async () => ({ ...STATE, link: null, joins: [], doors: { password: false, connections: 0 } }) as never);
    await mount(createElement(Harness));
    expect($("invite-link-none")).not.toBeNull();
    expect($("invite-link-no-way-in")).not.toBeNull();
    expect(($("invite-link-create") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Invite landing password sign-up", () => {
  it("asks for the address, sends it with the code request, and words a domain refusal", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ code: "invite_link_domain" }), { status: 403, headers: { "content-type": "application/json" } });
    }));
    await mount(createElement(SetPasswordForm, { token: "wil_abc", mode: "accept", onDone: () => {}, askEmail: true }));
    const email = $("set-password-email") as HTMLInputElement;
    expect(email).not.toBeNull();
    expect($("set-password-code-step"), "code step shown").not.toBeNull();
    expect(($("set-password-send-code") as HTMLButtonElement).disabled, "send disabled without an address").toBe(true);
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setValue.call(email, "me@other.test"); email.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { $("set-password-send-code")!.click(); });
    await settle();
    expect(calls[0]!.url).toContain("/auth/local/accept/code");
    expect(calls[0]!.body).toMatchObject({ token: "wil_abc", email: "me@other.test" });
    expect($("set-password-error")?.textContent).toContain("auth.errorInviteLinkDomain");
  });
});

describe("Invite link locale strings", () => {
  const locale = (l: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${l}.json`), "utf8")) as Record<string, Record<string, unknown>>;
  const en = locale("en");
  const linkKeys = Object.keys(en.inviteLink as object);
  const authKeys = ["inviteLinkEmail", "inviteLinkEmailHint", "inviteLinkEmailInvalid", "inviteLinkIdentifierTaken", "errorInviteLinkDomain", "inviteLinkDomains", "inviteLinkAnyVerified"];
  it("finds keys in the namespace", () => {
    expect(linkKeys.length).toBeGreaterThan(50);
    expect(LANGS.length).toBeGreaterThanOrEqual(12);
  });
  it.each(LANGS)("%s", (lang) => {
    const loc = locale(lang);
    const link = loc.inviteLink as Record<string, string>;
    expect(linkKeys.filter((k) => typeof link?.[k] !== "string" || !link[k]!.trim())).toEqual([]);
    expect(authKeys.filter((k) => typeof loc.auth?.[k] !== "string")).toEqual([]);
    for (const k of linkKeys) {
      const want = ((en.inviteLink as Record<string, string>)[k]!.match(/\{\{\w+\}\}/g) ?? []).sort();
      expect((link[k]!.match(/\{\{\w+\}\}/g) ?? []).sort(), `${lang} inviteLink.${k}`).toEqual(want);
    }
  });
  it("does not use 版 in Japanese", () => {
    const ja = locale("ja");
    const text = JSON.stringify([ja.inviteLink, authKeys.map((k) => ja.auth?.[k]), (ja.auditAction as Record<string, unknown>).invite]);
    expect(text).not.toContain("版");
  });
});

describe("Invite link approval", () => {
  it("saves the approval switch and keeps it when untouched", async () => {
    expect(settingsFromDraft({ expiry: "30", maxUses: "", domains: [], requireApproval: true }, 10000, { includeExpiry: false }))
      .toEqual({ ok: true, body: { maxUses: null, allowedDomains: [], requireApproval: true } });
    await mount(createElement(Harness));
    const sw = $("invite-link-require-approval")!;
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await act(async () => { sw.click(); });
    await act(async () => { $("invite-link-save")!.click(); });
    await settle();
    expect(updateInviteLinkMock).toHaveBeenCalledWith("tok", expect.objectContaining({ requireApproval: true }));
  });

  it("lists requests, approves directly and confirms before denying", async () => {
    const changed = vi.fn();
    await mount(createElement(InviteLinkRequests, { token: "tok", pending: 2, onChanged: changed }));
    expect(document.querySelectorAll('[data-testid="invite-link-request"]')).toHaveLength(2);
    expect($("invite-link-request-seat-full")?.textContent).toContain("inviteLink.requestSeatFull");
    const approve = () => (document.querySelectorAll('[data-testid="invite-link-request-approve"]')[0] as HTMLElement).click();
    await act(async () => { approve(); });
    await settle();
    expect(approveMock).toHaveBeenCalledWith("tok", "r1");
    expect(changed).toHaveBeenCalled();
    approveMock.mockImplementationOnce(async () => { throw Object.assign(new ApiError(402, "/x", "seat_limit"), { code: "seat_limit" }); });
    await act(async () => { approve(); });
    await settle();
    expect(notifyError).toHaveBeenCalledWith("inviteLink.approveSeatFull");
    await act(async () => { (document.querySelectorAll('[data-testid="invite-link-request-deny"]')[1] as HTMLElement).click(); });
    expect(denyMock).not.toHaveBeenCalled();
    await act(async () => { $("invite-link-request-deny-confirm")!.click(); });
    await settle();
    expect(denyMock).toHaveBeenCalledWith("tok", "r2");
  });

  it("renders nothing when no request is waiting", async () => {
    await mount(createElement(InviteLinkRequests, { token: "tok", pending: 0, onChanged: () => {} }));
    expect($("invite-link-requests")).toBeNull();
    expect(listRequestsMock).not.toHaveBeenCalled();
  });

  it("reports a 202 from password sign-up as a pending request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ pending: true }), { status: 202, headers: { "content-type": "application/json" } })));
    const done = vi.fn();
    await mount(createElement(SetPasswordForm, { token: "wil_abc", mode: "accept", onDone: done, needsCode: false }));
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const el of Array.from(document.querySelectorAll('input[type="password"]')) as HTMLInputElement[]) {
      await act(async () => { setValue.call(el, "correct horse battery staple orchid"); el.dispatchEvent(new Event("input", { bubbles: true })); });
    }
    await act(async () => { (document.querySelector("form") as HTMLFormElement).requestSubmit(); });
    await settle();
    expect(done).toHaveBeenCalledWith({ pending: true });
  });

  it("confirms a federated request was sent and offers no sign-in", async () => {
    window.history.replaceState(null, "", "/invite?requested=1");
    await mount(createElement(InviteLanding));
    expect($("invite-link-requested")?.textContent).toContain("auth.inviteLinkRequested");
    expect($("invite-door-password")).toBeNull();
    window.history.replaceState(null, "", "/");
  });
});

describe("Invite link with SCIM provisioning", () => {
  it("says links are off and disables the create button", async () => {
    getInviteLinkMock.mockImplementation(async () => ({ ...STATE, link: null, scimManaged: true }) as never);
    await mount(createElement(Harness));
    expect($("invite-link-scim-managed")?.textContent).toContain("inviteLink.scimManaged");
    expect(($("invite-link-create") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Invite link approval on a server that sends no mail", () => {
  afterEach(() => { mail.off = false; window.history.replaceState(null, "", "/"); });

  it.each([[true, "inviteLink.denyBodyNoMail"], [false, "inviteLink.denyBody "]] as const)("words the refusal (mail off: %s)", async (off, key) => {
    mail.off = off;
    await mount(createElement(InviteLinkRequests, { token: "tok", pending: 2, onChanged: () => {} }));
    await act(async () => { (document.querySelectorAll('[data-testid="invite-link-request-deny"]')[1] as HTMLElement).click(); });
    expect(document.body.textContent).toContain(key);
  });

  it.each([[true, "auth.inviteLinkRequestedNoMail"], [false, "auth.inviteLinkRequested"]] as const)("tells the requester how they will hear (mail off: %s)", async (off, key) => {
    mail.off = off;
    window.history.replaceState(null, "", "/invite?requested=1");
    await mount(createElement(InviteLanding));
    expect($("invite-link-requested")!.textContent).toBe(key);
  });
});
