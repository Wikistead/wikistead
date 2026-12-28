// @vitest-environment happy-dom
// "Delete my account" for a user without a password or factor, using the emailed link. t returns keys;
// the last block checks the locale files.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const logout = vi.fn(async () => {});
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ logout, token: "" }) }));

const notifyError = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { error: (m: string) => notifyError(m), success: vi.fn() } }));

const apiFetch = vi.fn<(path: string, bearer: string, init?: RequestInit) => Promise<unknown>>();
class FakeApiError extends Error {
  constructor(public code?: string) { super(code); }
}
vi.mock("../data/apiClient", () => ({ apiFetch: (...a: Parameters<typeof apiFetch>) => apiFetch(...a), ApiError: FakeApiError }));

const STATE = { scheduled: false, requestedAt: null, purgeAfter: null, graceDays: 30, backupRetentionDays: 14 };
let deletion: { data?: unknown; isError: boolean; refetch: () => void } = { isError: false, refetch: vi.fn() };
let hasPassword = false;
vi.mock("../data/queries", () => ({
  useMyDeletion: () => deletion,
  useCancelMyDeletion: () => ({ mutate: vi.fn(), isPending: false }),
  useMyFactors: () => ({ data: { factors: [] }, isError: false, refetch: vi.fn() }),
  useMyRecoveryCodes: () => ({ data: { hasPassword }, isError: false, refetch: vi.fn() }),
  useRecoveryReauthChallenge: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

// Whether the server can send mail. Off by default, so the cases above run with mail configured.
const mail = vi.hoisted(() => ({ off: false }));
vi.mock("../data/mail-delivery", async () => {
  const { mailFor } = await import("../data/mail-claims");
  return { useMail: () => mailFor(mail.off) };
});
const { DeleteAccountSection } = await import("./DeleteAccountSection");

let host: HTMLDivElement;
let root: Root;
const q = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const click = (id: string) => act(() => { q(id)!.click(); });
const type = (id: string, value: string) => act(() => {
  const el = q(id) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const body = (call = 0) => JSON.parse(String(apiFetch.mock.calls[call]![2]!.body)) as Record<string, unknown>;
const mount = () => {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(DeleteAccountSection)); });
};

beforeEach(() => {
  apiFetch.mockReset();
  logout.mockClear();
  notifyError.mockClear();
  hasPassword = false;
  deletion = { data: { ...STATE, proofByEmail: true }, isError: false, refetch: vi.fn() };
  window.history.replaceState(null, "", "/settings/account");
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("emailed link offer", () => {
  it("offers 'Email me a link', requests it and says where it was sent", async () => {
    mount();
    expect(q("delete-account-consequences")).toBeNull();
    click("delete-account-open");
    expect(q("delete-account-email"), "the email offer, not a refusal").not.toBeNull();
    expect(q("delete-account-consequences"), "told before the link is asked for").not.toBeNull();
    expect(notifyError).not.toHaveBeenCalled();
    expect(apiFetch, "no request on open").not.toHaveBeenCalled();

    apiFetch.mockResolvedValueOnce({ sent: true, expiresInMinutes: 30 });
    click("delete-account-email-send");
    await flush();
    expect(apiFetch.mock.calls[0]![0]).toBe("/me/deletion/link");
    expect(apiFetch.mock.calls[0]![2]).toMatchObject({ method: "POST" });
    expect(q("delete-account-email-sent")?.textContent).toBe("accountDeletionSettings.emailSent");
    expect(logout).not.toHaveBeenCalled();
  });

  it("shows the refusal without proofByEmail", () => {
    deletion = { data: { ...STATE, proofByEmail: false }, isError: false, refetch: vi.fn() };
    mount();
    click("delete-account-open");
    expect(q("delete-account-email")).toBeNull();
    expect(notifyError).toHaveBeenCalledWith("accountDeletionSettings.proofUnavailable");
  });

  it("asks for the password instead when the user has one", () => {
    hasPassword = true;
    deletion = { data: { ...STATE, proofByEmail: false }, isError: false, refetch: vi.fn() };
    mount();
    click("delete-account-open");
    expect(q("delete-account-email")).toBeNull();
    expect(q("recovery-reauth")).not.toBeNull();
  });

  it("reports a refused link request", async () => {
    mount();
    click("delete-account-open");
    apiFetch.mockRejectedValueOnce(new FakeApiError("too_many_links"));
    click("delete-account-email-send");
    await flush();
    expect(notifyError).toHaveBeenCalledWith("accountDeletionSettings.emailTooMany");
    expect(q("delete-account-email-sent")).toBeNull();
  });
});

describe("arriving through the link", () => {
  it("removes the token from the URL, confirms with it and signs out", async () => {
    window.history.replaceState(null, "", "/settings/account?deletion_token=wep_abc&tab=x");
    mount();
    expect(window.location.search, "token removed from the URL").toBe("?tab=x");
    expect(q("delete-account-email-confirm")).not.toBeNull();
    expect(q("delete-account-consequences"), "told again at the mailed confirm step").not.toBeNull();
    expect(apiFetch, "no request before confirm").not.toHaveBeenCalled();

    apiFetch.mockResolvedValueOnce({ scheduled: true });
    click("delete-account-email-submit");
    await flush();
    expect(apiFetch.mock.calls[0]![0]).toBe("/me/deletion");
    expect(body()).toEqual({ emailToken: "wep_abc" });
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("lets a sole member confirm the workspace and reuses the link", async () => {
    window.history.replaceState(null, "", "/settings/account?deletion_token=wep_abc");
    mount();
    apiFetch.mockRejectedValueOnce(new FakeApiError("sole_member"));
    click("delete-account-email-submit");
    await flush();
    expect(q("delete-account-workspace")).not.toBeNull();
    type("delete-account-slug", "acme");
    apiFetch.mockResolvedValueOnce({ scheduled: true });
    click("delete-account-slug-continue");
    await flush();
    expect(q("recovery-reauth"), "the link is the proof: nothing to type").toBeNull();
    expect(body(1)).toEqual({ emailToken: "wep_abc", deleteWorkspace: true, confirmSlug: "acme" });
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("reports an expired link and offers a new one without signing out", async () => {
    window.history.replaceState(null, "", "/settings/account?deletion_token=wep_old");
    mount();
    apiFetch.mockRejectedValueOnce(new FakeApiError("reauth_required"));
    click("delete-account-email-submit");
    await flush();
    expect(q("delete-account-refusal")?.textContent).toBe("accountDeletionSettings.emailLinkExpired");
    expect(logout).not.toHaveBeenCalled();
    click("delete-account-open");
    expect(q("delete-account-email")).not.toBeNull();
  });
});

describe("shipped copy", () => {
  const LOCALES = resolve(import.meta.dirname, "../i18n/locales");
  const load = (l: string) => JSON.parse(readFileSync(resolve(LOCALES, `${l}.json`), "utf8")).accountDeletionSettings as Record<string, string>;
  const KEYS = ["emailOffer", "emailSend", "emailSent", "emailFailed", "emailTooMany", "emailConfirmPrompt", "emailLinkExpired"];
  it("all twelve locales have the keys, translated, with the minutes placeholder", () => {
    const en = load("en");
    const locales = ["de", "en", "es", "fr", "it", "ja", "ko", "nl", "pt-BR", "ru", "uk", "zh-Hans"];
    expect(locales).toHaveLength(12);
    for (const l of locales) {
      const b = load(l);
      for (const k of KEYS) {
        expect(b[k], `${l} ${k}`).toBeTruthy();
        if (l !== "en") expect(b[k], `${l} ${k} is translated`).not.toBe(en[k]);
      }
      expect(b.emailSent!.includes("{{minutes}}"), `${l} emailSent`).toBe(true);
    }
    expect(load("ja").emailSend).toBe("メールでリンクを受け取る");
  });
});

describe("emailed link on a server that sends no mail", () => {
  afterEach(() => { mail.off = false; });
  it("says so and offers no send button", async () => {
    mail.off = true;
    mount();
    click("delete-account-open");
    await flush();
    expect(q("delete-account-email")!.textContent).toContain("accountDeletionSettings.emailUnavailable");
    expect(q("delete-account-email-send")).toBeNull();
  });
});
