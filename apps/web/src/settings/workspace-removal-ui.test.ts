// @vitest-environment happy-dom
// The removal screen (Admin, Workspace, Danger zone) and the banner on every page. Real react-dom render;
// network, session and query hooks mocked. Copy is asserted as i18n keys, with locale text in the last block.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o && "date" in o ? `${k}|${String(o.date)}` : k), i18n: { language: "en" } }),
}));
vi.mock("react-router-dom", () => ({
  Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => createElement("a", { href: to, ...rest }, children),
}));
// General leads with the name section. This file is about the delete zone (the name has its own test).
vi.mock("./WorkspaceNameSection", () => ({ WorkspaceNameSection: () => null }));
vi.mock("./SettingsShell", () => ({
  SettingsPane: ({ children, testId }: { children: ReactNode; testId?: string }) => createElement("div", { "data-testid": testId }, children),
}));

let isAdmin = true;
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "", isAdmin }) }));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead" }));

const notifyError = vi.fn();
const notifySuccess = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { error: (...a: unknown[]) => notifyError(...a), success: (m: string) => notifySuccess(m) } }));

const invalidate = vi.fn();
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: invalidate }) }));

const apiFetch = vi.fn<(path: string, bearer: string, init?: RequestInit) => Promise<unknown>>();
class FakeApiError extends Error {
  constructor(public code?: string, public status = 400) { super(code); }
}
const FROZEN = "wks:workspace-removal-pending";
vi.mock("../data/apiClient", () => ({ apiFetch: (...a: Parameters<typeof apiFetch>) => apiFetch(...a), ApiError: FakeApiError, WORKSPACE_FROZEN_EVENT: FROZEN }));

type Removal = Record<string, unknown>;
let hasPassword = true;
let issuerReauth = false;
let removal: { data?: Removal; isError: boolean; refetch: () => void } = { isError: false, refetch: vi.fn() };
let notice: { data?: unknown } = {};
const restoreMutate = vi.fn();
vi.mock("../data/queries", () => ({
  useWorkspaceRemoval: () => removal,
  useWorkspaceRemovalNotice: () => notice,
  useRestoreWorkspaceRemoval: () => ({ mutate: restoreMutate, isPending: false }),
  useMyFactors: () => ({ data: { factors: [] }, isError: false, refetch: vi.fn() }),
  useMyRecoveryCodes: () => ({ data: { hasPassword, issuerReauth }, isError: false, refetch: vi.fn() }),
  useRecoveryReauthChallenge: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

// Whether the server can send mail. Off by default, so the cases above run with mail configured.
const mail = vi.hoisted(() => ({ off: false }));
vi.mock("../data/mail-delivery", async () => {
  const { mailFor } = await import("../data/mail-claims");
  return { useMail: () => mailFor(mail.off) };
});
const { AdminWorkspaceTab } = await import("./AdminWorkspaceTab");
const { resetIssuerReauthForTests } = await import("./issuer-reauth");
const { WorkspaceRemovalBanner, restoreFailureKey, restoredKey } = await import("../app/WorkspaceRemovalBanner");

let host: HTMLDivElement;
let root: Root;
const q = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const type = (id: string, value: string) => act(() => {
  const el = q(id) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const click = (id: string) => act(() => { q(id)!.click(); });
const body = (call = 0) => JSON.parse(String(apiFetch.mock.calls[call]![2]!.body)) as Record<string, unknown>;
const mount = (node: ReactNode) => act(() => { root = createRoot(host); root.render(node); });

const open: Removal = { scheduled: false, graceDays: 30, backupRetentionDays: 14, slug: "acme" };
const due: Removal = { scheduled: true, requestedAt: "2026-12-01T00:00:00.000Z", requestedBy: "u1", purgeAfter: "2026-12-31T00:00:00.000Z", graceDays: 30, backupRetentionDays: 14, slug: "acme" };

beforeEach(() => {
  apiFetch.mockReset(); notifyError.mockClear(); notifySuccess.mockClear(); invalidate.mockClear(); restoreMutate.mockClear();
  isAdmin = true;
  hasPassword = true;
  issuerReauth = false;
  window.history.replaceState(null, "", "/admin/workspace");
  resetIssuerReauthForTests();
  sessionStorage.clear();
  removal = { data: open, isError: false, refetch: vi.fn() };
  notice = {};
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the Danger zone says what happens after the press, before it asks for anything", () => {
  it("rests as heading, line and button, with no consequences or export link before pressing", () => {
    mount(createElement(AdminWorkspaceTab));
    expect(q("workspace-danger-hint")!.textContent).toContain("adminWorkspace.dangerHint");
    expect(q("workspace-removal-open")).not.toBeNull();
    expect(q("workspace-removal-consequences")).toBeNull();
    expect(q("workspace-removal-export")).toBeNull();
    expect(q("workspace-removal-slug"), "nothing is asked until the button is pressed").toBeNull();
  });

  it("does not say administrators are emailed on a server that sends no mail", () => {
    mail.off = true;
    mount(createElement(AdminWorkspaceTab));
    click("workspace-removal-open");
    const list = q("workspace-removal-consequences")!.textContent!;
    mail.off = false;
    expect(list).toContain("adminWorkspace.pointNoMail");
    expect(list).not.toContain("adminWorkspace.pointMail");
  });

  it("pressing lists the consequences and links to the export above the name field", () => {
    mount(createElement(AdminWorkspaceTab));
    click("workspace-removal-open");
    const list = q("workspace-removal-consequences")!;
    for (const k of ["pointReadOnly", "pointBilling", "pointDelete", "pointBackups", "pointMail"]) expect(list.textContent, k).toContain(`adminWorkspace.${k}`);
    expect(list.textContent).not.toContain("adminWorkspace.pointNoMail");
    expect(q("workspace-removal-export")!.getAttribute("href"), "the export lives on the account page").toBe("/settings/account");
    expect(list.compareDocumentPosition(q("workspace-removal-slug")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("asks for the typed name, then the proof, and posts both once", async () => {
    mount(createElement(AdminWorkspaceTab));
    click("workspace-removal-open");
    expect((q("workspace-removal-confirm")!.textContent ?? "")).toContain("adminWorkspace.slugLabel");
    expect((q("workspace-removal-slug-continue") as HTMLButtonElement).disabled, "empty name: cannot continue").toBe(true);
    type("workspace-removal-slug", "acme");
    click("workspace-removal-slug-continue");
    type("recovery-reauth-password", "hunter2");
    apiFetch.mockResolvedValueOnce({ scheduled: true });
    click("recovery-reauth-submit");
    await flush();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls[0]![0]).toBe("/tenant/removal");
    expect(apiFetch.mock.calls[0]![2]!.method).toBe("POST");
    expect(body()).toEqual({ password: "hunter2", confirmSlug: "acme" });
  });

  it("explains a wrong name, a missing proof and an operator-only workspace", async () => {
    mount(createElement(AdminWorkspaceTab));
    const run = async (code: string) => {
      click("workspace-removal-open");
      type("workspace-removal-slug", "wrong");
      click("workspace-removal-slug-continue");
      type("recovery-reauth-password", "hunter2");
      apiFetch.mockRejectedValueOnce(new FakeApiError(code, 400));
      click("recovery-reauth-submit");
      await flush();
    };
    await run("confirm_mismatch");
    expect(q("workspace-removal-refusal")!.textContent).toBe("adminWorkspace.confirmMismatch");
    expect(q("workspace-removal-confirm"), "back at the name step").not.toBeNull();
    click("workspace-removal-slug-continue"); // still holds "wrong". Proceed to the proof step again, then cancel out
    await act(async () => { document.body.querySelector<HTMLButtonElement>("button[type=button]")!.click(); });
    await run("removal_needs_operator");
    expect(q("workspace-removal-refusal")!.textContent).toBe("adminWorkspace.needsOperator");
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("a rejected proof is a toast with the reauth wording, not the generic failure", async () => {
    mount(createElement(AdminWorkspaceTab));
    click("workspace-removal-open");
    type("workspace-removal-slug", "acme");
    click("workspace-removal-slug-continue");
    type("recovery-reauth-password", "nope");
    apiFetch.mockRejectedValueOnce(new FakeApiError("reauth_required", 401));
    click("recovery-reauth-submit");
    await flush();
    expect(notifyError).toHaveBeenCalledWith("adminWorkspace.reauthFailed");
  });

  it("refreshes both the screen's state and the banner's after the request", async () => {
    mount(createElement(AdminWorkspaceTab));
    click("workspace-removal-open");
    type("workspace-removal-slug", "acme");
    click("workspace-removal-slug-continue");
    type("recovery-reauth-password", "hunter2");
    apiFetch.mockResolvedValueOnce({});
    click("recovery-reauth-submit");
    await flush();
    const keys = invalidate.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));
    expect(keys).toContain(JSON.stringify(["tenant", "removal"]));
    expect(keys).toContain(JSON.stringify(["tenant", "removal-notice"]));
  });
});

describe("an account-issuer member proves it is them at the account issuer", () => {
  it("with no local proof, offers \"authenticate again\" and starts the round trip", async () => {
    hasPassword = false;
    issuerReauth = true;
    const assign = vi.fn();
    const realLocation = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...realLocation, href: realLocation.href, pathname: "/admin/workspace", assign } });
    try {
      mount(createElement(AdminWorkspaceTab));
      click("workspace-removal-open");
      type("workspace-removal-slug", "acme");
      click("workspace-removal-slug-continue");
      expect(q("workspace-removal-refusal"), "not adminWorkspace.proofUnavailable").toBeNull();
      expect(q("recovery-reauth-password"), "no local proof is offered").toBeNull();
      expect(q("recovery-reauth-issuer-note")!.textContent).toBe("account.recoveryReauthIssuerHint");
      apiFetch.mockResolvedValueOnce({ url: "https://accounts.example/oidc/auth?x=1" });
      click("recovery-reauth-issuer-start");
      await flush();
      expect(apiFetch.mock.calls[0]![0]).toBe("/auth/reauth/start");
      expect(body()).toEqual({ returnTo: "/admin/workspace" });
      expect(JSON.parse(sessionStorage.getItem("wks.issuerReauth")!), "the typed name survives the trip")
        .toEqual({ screen: "workspace-removal", saved: "acme" });
      expect(assign).toHaveBeenCalledWith("https://accounts.example/oidc/auth?x=1");
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: realLocation });
    }
  });

  it("sends issuerReauth (no password) when back with reauth=ok", async () => {
    issuerReauth = true;
    hasPassword = false;
    sessionStorage.setItem("wks.issuerReauth", JSON.stringify({ screen: "workspace-removal", saved: "acme" }));
    window.history.replaceState(null, "", "/admin/workspace?reauth=ok");
    resetIssuerReauthForTests();
    mount(createElement(AdminWorkspaceTab));
    await flush();
    expect(window.location.search, "the marker leaves the URL").toBe("");
    expect(q("recovery-reauth-issuer-note")!.textContent).toBe("account.recoveryReauthIssuerDone");
    apiFetch.mockResolvedValueOnce({ scheduled: true });
    click("recovery-reauth-submit");
    await flush();
    expect(apiFetch.mock.calls[0]![0]).toBe("/tenant/removal");
    expect(body()).toEqual({ issuerReauth: true, confirmSlug: "acme" });
  });

  it("says the failure and sends nothing when back with reauth=failed", async () => {
    issuerReauth = true;
    sessionStorage.setItem("wks.issuerReauth", JSON.stringify({ screen: "workspace-removal", saved: "acme" }));
    window.history.replaceState(null, "", "/admin/workspace?reauth=failed");
    resetIssuerReauthForTests();
    mount(createElement(AdminWorkspaceTab));
    await flush();
    expect(q("workspace-removal-refusal")!.textContent).toBe("adminWorkspace.reauthFailed");
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("a member who did not come through the issuer is not offered it", () => {
    mount(createElement(AdminWorkspaceTab));
    click("workspace-removal-open");
    type("workspace-removal-slug", "acme");
    click("workspace-removal-slug-continue");
    expect(q("recovery-reauth-issuer")).toBeNull();
    expect(q("recovery-reauth-password")).not.toBeNull();
  });
});

describe("while a removal is scheduled the section is its own undo", () => {
  it("shows the date and a Restore button instead of the consequences", () => {
    removal = { data: due, isError: false, refetch: vi.fn() };
    mount(createElement(AdminWorkspaceTab));
    expect(q("workspace-removal-scheduled")!.textContent).toContain("adminWorkspace.scheduledBody|");
    expect(q("workspace-removal-consequences")).toBeNull();
    expect(q("workspace-removal-open")).toBeNull();
    click("workspace-removal-restore-tab");
    expect(restoreMutate).toHaveBeenCalledTimes(1);
  });

  it("a failed state read is a retryable failure, not a blank section", () => {
    removal = { data: undefined, isError: true, refetch: vi.fn() };
    mount(createElement(AdminWorkspaceTab));
    expect(q("workspace-danger-failed")).not.toBeNull();
    expect(q("workspace-removal-open")).toBeNull();
  });
});

describe("after a restore that could not keep the paid plan", () => {
  const ended: Removal = { ...open, paidPlanEnded: { at: "2026-12-17T00:00:00.000Z" } };

  it("the success toast says the paid plan ended", () => {
    expect(restoredKey({ scheduled: false, paidPlanEnded: { at: "x" } })).toBe("workspaceRemoval.restoredPlanEnded");
    expect(restoredKey({ scheduled: false, paidPlanEnded: null })).toBe("workspaceRemoval.restored");
    expect(restoredKey(undefined)).toBe("workspaceRemoval.restored");
    removal = { data: due, isError: false, refetch: vi.fn() };
    mount(createElement(AdminWorkspaceTab));
    click("workspace-removal-restore-tab");
    const opts = restoreMutate.mock.calls[0]![1] as { onSuccess: (s: unknown) => void };
    opts.onSuccess({ scheduled: false, paidPlanEnded: { at: "x" } });
    expect(notifySuccess).toHaveBeenCalledWith("workspaceRemoval.restoredPlanEnded");
  });

  it("the Workspace tab shows a dismissible notice linking to the upgrade Checkout", async () => {
    removal = { data: ended, isError: false, refetch: vi.fn() };
    mount(createElement(AdminWorkspaceTab));
    expect(q("workspace-plan-ended")!.textContent).toContain("adminWorkspace.planEndedBody");
    expect(q("workspace-plan-ended-upgrade")!.getAttribute("href"), "the billing tab carries the normal upgrade Checkout").toBe("/admin/billing");
    apiFetch.mockResolvedValueOnce(undefined);
    click("workspace-plan-ended-dismiss");
    await flush();
    expect(apiFetch.mock.calls[0]![0]).toBe("/tenant/removal/plan-notice");
    expect(apiFetch.mock.calls[0]![2]!.method).toBe("DELETE");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tenant", "removal"] });
  });

  it("no notice when the plan was kept", () => {
    mount(createElement(AdminWorkspaceTab));
    expect(q("workspace-plan-ended")).toBeNull();
  });
});

describe("the banner on every page", () => {
  it("renders nothing when no removal is scheduled", () => {
    notice = { data: { scheduled: false } };
    mount(createElement(WorkspaceRemovalBanner));
    expect(q("workspace-removal-banner")).toBeNull();
  });

  it("tells a member the purge date and whom to ask, with no Restore button", () => {
    isAdmin = false;
    notice = { data: { scheduled: true, purgeAfter: "2026-12-31T00:00:00.000Z" } };
    mount(createElement(WorkspaceRemovalBanner));
    expect(q("workspace-removal-banner-body")!.textContent).toMatch(/^workspaceRemoval\.bannerBody\|.*2026/);
    expect(q("workspace-removal-banner-member")!.textContent).toBe("workspaceRemoval.bannerMember");
    expect(q("workspace-removal-restore")).toBeNull();
  });

  it("gives an administrator the Restore button", () => {
    notice = { data: { scheduled: true, purgeAfter: "2026-12-31T00:00:00.000Z" } };
    mount(createElement(WorkspaceRemovalBanner));
    expect(q("workspace-removal-banner-member")).toBeNull();
    click("workspace-removal-restore");
    expect(restoreMutate).toHaveBeenCalledTimes(1);
  });

  it("maps each restore refusal to the sentence that says what happened", () => {
    expect(restoreFailureKey(new FakeApiError("removal_grace_expired", 410))).toBe("workspaceRemoval.restoreExpired");
    // Billing never refuses a restore, so a 502 is just a failure and gets no billing sentence.
    expect(restoreFailureKey(new FakeApiError("billing_restore_failed", 502))).toBe("workspaceRemoval.restoreFailed");
    expect(restoreFailureKey(new FakeApiError(undefined, 500))).toBe("workspaceRemoval.restoreFailed");
    expect(restoreFailureKey(new Error("offline"))).toBe("workspaceRemoval.restoreFailed");
  });

  it("a refused write (423) refreshes the notice and shows one explanatory toast", () => {
    notice = { data: { scheduled: true, purgeAfter: "2026-12-31T00:00:00.000Z" } };
    mount(createElement(WorkspaceRemovalBanner));
    act(() => { window.dispatchEvent(new Event(FROZEN)); });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tenant", "removal-notice"] });
    expect(notifyError).toHaveBeenCalledWith("workspaceRemoval.frozenToast", { id: "workspace-removal-frozen" });
  });

  it("stops listening when it unmounts", () => {
    notice = { data: { scheduled: false } };
    mount(createElement(WorkspaceRemovalBanner));
    act(() => root.unmount());
    root = createRoot(host);
    act(() => { window.dispatchEvent(new Event(FROZEN)); });
    expect(notifyError).not.toHaveBeenCalled();
  });
});

describe("the shipped copy", () => {
  const dir = resolve(import.meta.dirname, "../i18n/locales");
  const LANGS = ["en", "ja", "de", "fr", "es", "it", "nl", "pt-BR", "ru", "uk", "zh-Hans", "ko"];
  const load = (l: string) => JSON.parse(readFileSync(resolve(dir, `${l}.json`), "utf8")) as Record<string, Record<string, unknown>>;
  const en = load("en");
  const KEYS = [...Object.keys(en.workspaceRemoval!).map((k) => `workspaceRemoval.${k}`), ...Object.keys(en.adminWorkspace!).map((k) => `adminWorkspace.${k}`), "adminNav.workspace"];
  const get = (d: Record<string, Record<string, unknown>>, path: string) => { const [g, k] = path.split("."); return d[g!]?.[k!] as string | undefined; };

  it("every locale has every key with the same placeholders, translated", () => {

    expect(KEYS.length).toBeGreaterThan(30);
    for (const l of LANGS) {
      const d = load(l);
      for (const k of KEYS) {
        const v = get(d, k);
        expect(v, `${l} ${k}`).toBeTruthy();
        const slots = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort().join(",");
        expect(slots(v!), `${l} ${k} placeholders`).toBe(slots(get(en, k)!));
        if (l !== "en" && k !== "adminNav.workspace" && k !== "adminWorkspace.title") expect(v, `${l} ${k} is translated`).not.toBe(get(en, k));
      }
    }
  });

  it("the Japanese reads as Japanese, with the two numbers as parameters", () => {
    const ja = load("ja");
    expect(get(ja, "adminWorkspace.dangerHint")).toContain("{{days}}");
    expect(get(ja, "adminWorkspace.dangerTitle")).toBe("危険な操作");
    expect(get(ja, "workspaceRemoval.bannerTitle")).toBe("このワークスペースは削除が予約されています");
    for (const k of KEYS) expect(get(ja, k), `ja ${k}`).toMatch(/[぀-ヿ一-鿿]/);
  });
});
