// @vitest-environment happy-dom
// The account Security tab: password card, second-factor section for IdP-only members, the password
// form, sessions and connected apps. Rendered with `../data/queries` mocked.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = class {};

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: null }) }));
vi.mock("./SettingsShell", async () => {
  const { createElement: h } = await import("react");
  return {
    SettingsPane: ({ title, children }: { title: string; children: never }) =>
      h("div", null, h("h2", { "data-testid": "pane-title" }, title), children),
  };
});
const notify = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
vi.mock("../ui/toast", () => ({ notify }));

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
let factorsData: unknown;
const changePassword = { mutateAsync: vi.fn(), isPending: false };
let sessionsData: unknown = { sessions: [], more: 0, listable: true };
const revokeSession = { mutate: vi.fn(), isPending: false };
const signOutOthers = { mutate: vi.fn(), isPending: false };
let appsData: unknown = [];
let appsError = false;
const disconnectApp = { mutate: vi.fn(), isPending: false };

const mail = vi.hoisted(() => ({ off: false }));
vi.mock("../data/mail-delivery", async () => {
  const { mailFor } = await import("../data/mail-claims");
  return { useMail: () => mailFor(mail.off) };
});
vi.mock("../data/queries", () => ({
  useAccountSettings: () => ({ data: { notificationsEnabled: true, defaultEventMask: [] }, isError: false, isLoading: false }),
  useUpdateAccountSettings: () => idle,
  useMyFactors: () => ({ data: factorsData, isError: false, isPending: false, refetch: vi.fn() }),
  useStartTotpEnrolment: () => idle,
  useConfirmFactor: () => idle,
  useRemoveFactor: () => idle,
  useRemovePasskeyChallenge: () => idle,
  useRenameFactor: () => idle,
  useStartPasskeyEnrolment: () => idle,
  useConfirmPasskey: () => idle,
  useMyRecoveryCodes: () => ({ data: { remaining: 0, enabled: true, hasPassword: false }, isError: false }),
  useMintRecoveryCodes: () => idle,
  useRecoveryReauthChallenge: () => idle,
  useResetFactors: () => idle,
  // ConnectionsLinkPanel reads the product name.
  useBranding: () => ({ data: { productName: "Wikistead" } }),
  useMyConnections: () => ({ data: [], isLoading: false, isError: false }),
  useStartConnectionLink: () => idle,
  useUnlinkConnection: () => idle,
  useMySessions: () => ({ data: sessionsData, isError: false }),
  useRevokeSession: () => revokeSession,
  useSignOutOtherSessions: () => signOutOthers,
  useConnectedApps: () => ({ data: appsData, isError: appsError, refetch: vi.fn() }),
  useDisconnectApp: () => disconnectApp,
  useChangePassword: () => changePassword,
}));

const { SecurityTab, NotificationsTab } = await import("./AccountPage");
const { SecondFactorPanel } = await import("./SecondFactorPanel");
const { RecoveryCodesPanel } = await import("./RecoveryCodesPanel");
const { PasswordChangePanel, validatePasswordChange } = await import("./PasswordChangePanel");
const { ApiError } = await import("../data/apiClient");
const { SessionsPanel } = await import("./SessionsPanel");
const { ConnectedAppsPanel } = await import("./ConnectedAppsPanel");

const has = (html: string, id: string) => html.includes(`data-testid="${id}"`);
const RULE = { canChange: true, minLength: 12, maxLength: 1024 };
const FACTOR = { id: "f1", kind: "totp", label: "", createdAt: "2026-01-01", confirmedAt: "2026-01-01", lastUsedAt: null, counts: true };

describe("the Security tab", () => {
  it("draws the password card for a member with a password", () => {
    factorsData = { factors: [], stance: null, appliesToMe: true, password: RULE };
    expect(has(renderToStaticMarkup(createElement(SecurityTab)), "password-change-panel")).toBe(true);
  });

  it("draws no password card for a member without one", () => {
    factorsData = { factors: [], stance: null, appliesToMe: false, password: { ...RULE, canChange: false } };
    expect(has(renderToStaticMarkup(createElement(SecurityTab)), "password-change-panel")).toBe(false);
  });

  it("is titled Security, not Two-factor authentication", () => {
    factorsData = { factors: [], stance: null, appliesToMe: true, password: RULE };
    const html = renderToStaticMarkup(createElement(SecurityTab));
    expect(html).toContain('<h2 data-testid="pane-title">accountNav.security</h2>');
    expect(html).toContain("account.factorsTitle");
  });
});

describe("second-factor section for IdP-only members", () => {
  it("explains instead of offering enrolment", () => {
    factorsData = { factors: [], stance: null, appliesToMe: false };
    const html = renderToStaticMarkup(createElement(SecondFactorPanel));
    expect(has(html, "factor-managed-by-idp")).toBe(true);
    expect(has(html, "factor-add")).toBe(false);
    expect(has(html, "factor-add-passkey")).toBe(false);
  });

  it("lists existing factors for removal but offers no new one", () => {
    factorsData = { factors: [FACTOR], stance: null, appliesToMe: false };
    const html = renderToStaticMarkup(createElement(SecondFactorPanel));
    expect(has(html, "factor-row")).toBe(true);
    expect(has(html, "factor-remove")).toBe(true);
    expect(has(html, "factor-add")).toBe(false);
  });

  it("hides the recovery-code section when there is nothing to recover", () => {
    factorsData = { factors: [], stance: null, appliesToMe: false };
    expect(has(renderToStaticMarkup(createElement(RecoveryCodesPanel)), "recovery-codes-panel")).toBe(false);
  });

  it("offers enrolment and recovery codes to other members", () => {
    factorsData = { factors: [], stance: null, appliesToMe: true };
    expect(has(renderToStaticMarkup(createElement(SecondFactorPanel)), "factor-add")).toBe(true);
    expect(has(renderToStaticMarkup(createElement(SecondFactorPanel)), "factor-managed-by-idp")).toBe(false);
    expect(has(renderToStaticMarkup(createElement(RecoveryCodesPanel)), "recovery-codes-panel")).toBe(true);
  });
});

describe("validatePasswordChange", () => {
  const ok = { current: "old", next: "a".repeat(12), confirm: "a".repeat(12) };
  it("counts code points, as the server does", () => {
    expect(validatePasswordChange({ ...ok, next: "😀".repeat(11), confirm: "😀".repeat(11) }, RULE)).toBe("short");
    expect(validatePasswordChange({ ...ok, next: "😀".repeat(12), confirm: "😀".repeat(12) }, RULE)).toBeNull();
  });
  it("checks the confirmation", () => {
    expect(validatePasswordChange({ ...ok, confirm: "b".repeat(12) }, RULE)).toBe("mismatch");
  });
  it("uses the given minimum length", () => {
    expect(validatePasswordChange(ok, { minLength: 13, maxLength: 1024 })).toBe("short");
  });
});

describe("the password form", () => {
  let host: HTMLDivElement;
  let root: Root;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const type = (id: string, v: string) => {
    const el = host.querySelector(`[data-testid="${id}"]`) as HTMLInputElement;
    setter.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const submit = async () => {
    const form = host.querySelector('[data-testid="password-change-form"]') as HTMLFormElement;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  };
  const fill = (current: string, next: string, confirm: string) => act(() => {
    type("password-current", current); type("password-new", next); type("password-confirm", confirm);
  });

  beforeEach(async () => {
    changePassword.mutateAsync.mockReset();
    notify.success.mockReset(); notify.error.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(PasswordChangePanel, { rule: RULE })); });
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("sends the current and new password, then clears the form", async () => {
    changePassword.mutateAsync.mockResolvedValue(undefined);
    await fill("old password!", "a new long passphrase", "a new long passphrase");
    await submit();
    expect(changePassword.mutateAsync).toHaveBeenCalledWith({ currentPassword: "old password!", newPassword: "a new long passphrase" });
    expect(notify.success).toHaveBeenCalledWith("account.passwordChanged");
    expect((host.querySelector('[data-testid="password-new"]') as HTMLInputElement).value).toBe("");
  });

  it("does not send a mismatched confirmation", async () => {
    await fill("old password!", "a new long passphrase", "a different passphrase");
    await submit();
    expect(changePassword.mutateAsync).not.toHaveBeenCalled();
    expect(host.textContent).toContain("auth.passwordMismatch");
  });

  it("puts a wrong current password under the current-password field", async () => {
    changePassword.mutateAsync.mockRejectedValue(new ApiError(403, "/auth/local/password", "invalid credentials"));
    await fill("wrong", "a new long passphrase", "a new long passphrase");
    await submit();
    const current = host.querySelector('[data-testid="password-current"]') as HTMLInputElement;
    expect(current.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("account.passwordCurrentWrong");
  });

  it("show-passwords reveals all three fields", async () => {
    const input = host.querySelector('[data-testid="password-show"]') as HTMLInputElement;
    await act(async () => { input.click(); });
    for (const id of ["password-current", "password-new", "password-confirm"]) {
      expect((host.querySelector(`[data-testid="${id}"]`) as HTMLInputElement).type).toBe("text");
    }
  });
});

describe("the sessions section", () => {
  let host: HTMLDivElement;
  let root: Root;
  const now = Date.now();
  const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); };

  beforeEach(async () => {
    revokeSession.mutate.mockReset(); signOutOthers.mutate.mockReset();
    sessionsData = {
      sessions: [
        { id: "h-current", current: true, door: "local", device: "Chrome · macOS", createdAt: now - 86_400_000, lastActiveAt: now },
        { id: "h-other", current: false, door: "federated", device: null, createdAt: now - 2 * 86_400_000, lastActiveAt: now - 5 * 3600_000 },
      ],
      more: 0,
      listable: true,
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(SessionsPanel)); });
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("marks the current session and offers no sign-out on it", () => {
    const rows = Array.from(host.querySelectorAll('[data-testid="session-row"]'));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('[data-testid="session-current"]')).not.toBeNull();
    expect(rows[0]!.querySelector('[data-testid="session-revoke"]')).toBeNull();
    expect(rows[1]!.querySelector('[data-testid="session-revoke"]')).not.toBeNull();
  });

  it("names each session by browser and OS, or as unknown", () => {
    const devices = Array.from(host.querySelectorAll('[data-testid="session-device"]')).map((e) => e.textContent);
    expect(devices).toEqual(["Chrome · macOS", "account.sessionDeviceUnknown"]);
  });

  it("signs a session out only after the confirm, and by its handle", async () => {
    await click(host.querySelector('[data-testid="session-revoke"]'));
    expect(revokeSession.mutate, "not called before confirm").not.toHaveBeenCalled();
    await click(document.querySelector('[data-testid="session-revoke-confirm"]'));
    expect(revokeSession.mutate).toHaveBeenCalledWith("h-other", expect.anything());
  });

  it("signs out every other session only after the confirm", async () => {
    await click(host.querySelector('[data-testid="sessions-sign-out-others"]'));
    expect(signOutOthers.mutate).not.toHaveBeenCalled();
    await click(document.querySelector('[data-testid="session-revoke-confirm"]'));
    expect(signOutOthers.mutate).toHaveBeenCalledTimes(1);
  });
});

describe("the connected-apps section", () => {
  let host: HTMLDivElement;
  let root: Root;
  const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const draw = async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(ConnectedAppsPanel)); });
  };
  const texts = (id: string) => Array.from(host.querySelectorAll(`[data-testid="${id}"]`)).map((e) => e.textContent);

  beforeEach(() => {
    disconnectApp.mutate.mockReset(); notify.success.mockReset();
    appsError = false;
    appsData = [
      { clientId: "c1", name: "Claude", hosts: ["claude.ai"], access: "write", connectedAt: ago(9 * 86_400_000), lastUsedAt: ago(1000) },
      { clientId: "c2", name: null, hosts: ["localhost", "127.0.0.1"], access: "read", connectedAt: ago(9 * 86_400_000), lastUsedAt: ago(5 * 3600_000) },
    ];
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("is on the Security tab, after the sessions", () => {
    factorsData = { factors: [], stance: null, appliesToMe: true, password: RULE };
    const html = renderToStaticMarkup(createElement(SecurityTab));
    expect(html.indexOf('"connected-apps-panel"')).toBeGreaterThan(html.indexOf('"sessions-panel"'));
    host = document.createElement("div"); root = createRoot(host);
  });

  it("shows each app's name, redirect, permissions and last use", async () => {
    await draw();
    expect(texts("connected-app-name")).toEqual(["Claude", "account.connectedAppUnnamed"]);
    expect(texts("connected-app-hosts"), "two loopback spellings are one computer").toEqual(["claude.ai", "account.connectedAppThisComputer"]);
    expect(texts("connected-app-access")).toEqual(["account.connectedAppWrite", "account.connectedAppRead"]);
    expect(texts("connected-app-last-used")).toEqual(["account.sessionActiveRecently", "account.connectedAppLastUsed"]);
  });

  it("disconnects the selected app only after the confirm", async () => {
    await draw();
    await click(host.querySelectorAll('[data-testid="connected-app-disconnect"]')[1]!);
    expect(disconnectApp.mutate).not.toHaveBeenCalled();
    await click(document.querySelector('[data-testid="connected-app-disconnect-confirm"]'));
    expect(disconnectApp.mutate).toHaveBeenCalledWith("c2", expect.anything());
  });

  it("distinguishes an empty list, a failed read and an unsupported sign-in", async () => {
    appsData = [];
    await draw();
    expect(host.querySelector('[data-testid="connected-apps-empty"]')).not.toBeNull();
    act(() => root.unmount()); host.remove();
    appsError = true; appsData = undefined;
    await draw();
    expect(host.querySelector('[data-testid="connected-apps-failed"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="connected-apps-empty"]')).toBeNull();
    act(() => root.unmount()); host.remove();
    appsError = false; appsData = null;
    await draw();
    expect(host.querySelector('[data-testid="connected-apps-panel"]')).toBeNull();
  });
});

describe("email preferences on a server that sends no mail", () => {
  const input = (html: string, id: string) => html.match(new RegExp(`<input[^>]*data-testid="${id}"[^>]*>`))![0];
  it.each([true, false])("are explained and locked only then (mail off: %s)", (off) => {
    mail.off = off;
    const html = renderToStaticMarkup(createElement(NotificationsTab));
    mail.off = false;
    expect(has(html, "email-prefs-no-mail")).toBe(off);
    for (const id of ["email-immediate", "email-digest"]) expect(input(html, id).includes("disabled"), id).toBe(off);
  });
});
