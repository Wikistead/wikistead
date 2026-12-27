// @vitest-environment happy-dom
// "Delete my account" flow. Copy is asserted as i18n keys. Locale text is checked in the last block.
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

let deletion: { data?: unknown; isError: boolean; refetch: () => void } = { isError: false, refetch: vi.fn() };
const cancelMutate = vi.fn();
vi.mock("../data/queries", () => ({
  useEntitlements: () => ({ data: undefined }),
  useMyDeletion: () => deletion,
  useCancelMyDeletion: () => ({ mutate: cancelMutate, isPending: false }),
  useMyFactors: () => ({ data: { factors: [] }, isError: false, refetch: vi.fn() }),
  useMyRecoveryCodes: () => ({ data: { hasPassword: true }, isError: false, refetch: vi.fn() }),
  useRecoveryReauthChallenge: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

const { DeleteAccountSection } = await import("./DeleteAccountSection");

let host: HTMLDivElement;
let root: Root;
const q = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const type = (id: string, value: string) => act(() => {
  const el = q(id) as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const click = (id: string) => act(() => { q(id)!.click(); });
const submitPassword = async (password = "hunter2") => {
  type("recovery-reauth-password", password);
  click("recovery-reauth-submit");
  await flush();
};
const body = (call = 0) => JSON.parse(String(apiFetch.mock.calls[call]![2]!.body)) as Record<string, unknown>;

beforeEach(() => {
  apiFetch.mockReset();
  logout.mockClear();
  notifyError.mockClear();
  cancelMutate.mockClear();
  deletion = { data: { scheduled: false, requestedAt: null, purgeAfter: null, graceDays: 30, backupRetentionDays: 14 }, isError: false, refetch: vi.fn() };
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(DeleteAccountSection)); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("account deletion", () => {
  it("explains the consequences, re-authenticates, posts once and signs out", async () => {
    expect(q("delete-account-hint")!.textContent).toContain("accountDeletionSettings.hint");
    expect(q("delete-account-consequences"), "the resting section lists nothing").toBeNull();
    expect(q("delete-account")!.textContent).not.toContain("accountDeletionSettings.point");
    expect(q("recovery-reauth"), "no proof form until asked").toBeNull();

    click("delete-account-open");
    const text = q("delete-account-consequences")!.textContent!;
    for (const k of ["pointGrace", "pointKeep", "pointContent", "pointKeys", "pointBackups"]) {
      expect(text, `explains ${k} before anything happens`).toContain(`accountDeletionSettings.${k}`);
    }
    expect(apiFetch, "opening the form sends nothing").not.toHaveBeenCalled();
    apiFetch.mockResolvedValue({ scheduled: true });
    await submitPassword();

    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls[0]![0]).toBe("/me/deletion");
    expect(apiFetch.mock.calls[0]![2]).toMatchObject({ method: "POST" });
    expect(body()).toEqual({ password: "hunter2" });
    expect(logout, "signed out after the request").toHaveBeenCalledTimes(1);
  });

  it("tells a sole admin to hand over the role and stays signed in", async () => {
    apiFetch.mockRejectedValue(new FakeApiError("sole_admin"));
    click("delete-account-open");
    await submitPassword();
    expect(q("delete-account-refusal")?.textContent).toBe("accountDeletionSettings.soleAdmin");
    expect(q("recovery-reauth"), "the proof form is gone").toBeNull();
    expect(logout).not.toHaveBeenCalled();
  });

  it("lets a sole member delete the workspace too after typing its name", async () => {
    apiFetch.mockRejectedValueOnce(new FakeApiError("sole_member"));
    click("delete-account-open");
    await submitPassword();
    expect(q("delete-account-workspace"), "the workspace question appears").not.toBeNull();
    expect((q("delete-account-slug-continue") as HTMLButtonElement).disabled, "a name is required").toBe(true);

    type("delete-account-slug", "  acme ");
    click("delete-account-slug-continue");
    expect(q("recovery-reauth"), "a fresh proof is asked for").not.toBeNull();
    apiFetch.mockResolvedValueOnce({ scheduled: true });
    await submitPassword("again");

    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(body(1)).toEqual({ password: "again", deleteWorkspace: true, confirmSlug: "acme" });
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("returns to the name field on a wrong workspace name", async () => {
    apiFetch.mockRejectedValueOnce(new FakeApiError("sole_member"));
    click("delete-account-open");
    await submitPassword();
    type("delete-account-slug", "nope");
    click("delete-account-slug-continue");
    apiFetch.mockRejectedValueOnce(new FakeApiError("confirm_mismatch"));
    await submitPassword();
    expect(q("delete-account-workspace")).not.toBeNull();
    expect(q("delete-account-refusal")?.textContent).toBe("accountDeletionSettings.confirmMismatch");
    expect(logout).not.toHaveBeenCalled();
  });

  it("reports a failed re-authentication and keeps the account", async () => {
    apiFetch.mockRejectedValue(new FakeApiError("reauth_required"));
    click("delete-account-open");
    await submitPassword("wrong");
    expect(notifyError).toHaveBeenCalledWith("accountDeletionSettings.reauthFailed");
    expect(logout).not.toHaveBeenCalled();
  });

  it("shows a scheduled deletion with a cancel button", () => {
    deletion = { data: { scheduled: true, requestedAt: "2026-12-01T00:00:00Z", purgeAfter: "2026-12-31T00:00:00Z", graceDays: 30, backupRetentionDays: 14 }, isError: false, refetch: vi.fn() };
    act(() => root.render(createElement(DeleteAccountSection)));
    expect(q("delete-account-scheduled")).not.toBeNull();
    expect(q("delete-account-open"), "no second request while one is pending").toBeNull();
    click("delete-account-keep");
    expect(cancelMutate).toHaveBeenCalledTimes(1);
  });

  it("shows a retry instead of the delete button when loading fails", () => {
    deletion = { isError: true, refetch: vi.fn() };
    act(() => root.render(createElement(DeleteAccountSection)));
    expect(q("delete-account-failed")).not.toBeNull();
    expect(q("delete-account-open")).toBeNull();
  });
});

describe("shipped copy", () => {
  const LOCALES = resolve(import.meta.dirname, "../i18n/locales");
  const load = (l: string) => JSON.parse(readFileSync(resolve(LOCALES, `${l}.json`), "utf8")).accountDeletionSettings as Record<string, string>;
  it("has the copy and placeholders in every locale", () => {
    const en = load("en");
    for (const l of ["de", "en", "es", "fr", "it", "ja", "ko", "nl", "pt-BR", "ru", "uk", "zh-Hans"]) {
      const b = load(l);
      expect(Object.keys(b).sort(), l).toEqual(Object.keys(en).sort());
      for (const k of ["pointGrace", "pointBackups", "scheduled"]) {
        const ph = k === "scheduled" ? "{{date}}" : "{{days}}";
        expect(b[k]!.includes(ph), `${l} ${k}`).toBe(true);
      }
    }
  });
});
