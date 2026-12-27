// @vitest-environment happy-dom
// Every screen that requires re-authentication offers re-authenticating at the account issuer to members
// who signed in through it. Returning with `?reauth=ok` reopens only the panel that started the redirect,
// which then sends `issuerReauth: true` as its proof.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "", logout: vi.fn() }) }));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead" }));
vi.mock("../app/ProviderMark", () => ({ ProviderMark: () => null }));
vi.mock("../app/LoginScreen", () => ({ connectionName: () => "Acme SSO" }));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn() }));
const notifyError = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { error: (...a: unknown[]) => notifyError(...a), success: vi.fn() } }));

const apiFetch = vi.fn<(path: string, bearer: string, init?: RequestInit) => Promise<unknown>>();
class FakeApiError extends Error {
  constructor(public code?: string, public status = 400) { super(code); }
}
vi.mock("../data/apiClient", () => ({ apiFetch: (...a: Parameters<typeof apiFetch>) => apiFetch(...a), ApiError: FakeApiError }));

/** Every mutation the panels make, by name, with the proof they sent. */
const sent: { name: string; arg: unknown }[] = [];
const mutation = (name: string, result: unknown = {}) => ({
  mutateAsync: vi.fn(async (arg: unknown) => { sent.push({ name, arg }); return result; }),
  mutate: vi.fn(), isPending: false,
});
let issuerReauth = true;
let factors: { kind: string; confirmedAt: string | null }[] = [];
vi.mock("../data/queries", () => ({
  useMyFactors: () => ({ data: { factors, appliesToMe: true }, isError: false, refetch: vi.fn() }),
  useMyRecoveryCodes: () => ({ data: { enabled: true, remaining: 0, low: false, hasPassword: false, issuerReauth }, isError: false, refetch: vi.fn() }),
  useRecoveryReauthChallenge: () => mutation("challenge"),
  useMintRecoveryCodes: () => mutation("mint", { codes: ["a-b"] }),
  useResetFactors: () => mutation("reset"),
  useMyDataExport: () => ({ data: null, isError: false, refetch: vi.fn() }),
  useRequestDataExport: () => mutation("export"),
  useMyConnections: () => ({ data: [{ id: "c1", kind: "oidc", label: "Acme", linked: false }], isLoading: false, isError: false, refetch: vi.fn() }),
  useStartConnectionLink: () => mutation("link", { url: "https://idp.example/authorize" }),
  useUnlinkConnection: () => mutation("unlink"),
  useMyDeletion: () => ({ data: { scheduled: false, proofByEmail: false }, isError: false, refetch: vi.fn() }),
  useCancelMyDeletion: () => mutation("cancelDeletion"),
}));

// Whether the server can send mail. Off by default, so the cases above run with mail configured.
const mail = vi.hoisted(() => ({ off: false }));
vi.mock("../data/mail-delivery", async () => {
  const { mailFor } = await import("../data/mail-claims");
  return { useMail: () => mailFor(mail.off) };
});
const { RecoveryCodesPanel } = await import("./RecoveryCodesPanel");
const { ResetFactorsPanel } = await import("./ResetFactorsPanel");
const { DataExportPanel } = await import("./DataExportPanel");
const { ConnectionsLinkPanel } = await import("./ConnectionsLinkPanel");
const { DeleteAccountSection } = await import("./DeleteAccountSection");
const { resetIssuerReauthForTests } = await import("./issuer-reauth");

let host: HTMLDivElement;
let root: Root;
const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = (id: string) => act(() => {
  const el = q(id);
  expect(el, `the screen has ${id}`).not.toBeNull();
  el!.click();
});
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
const mount = (node: ReactNode) => act(() => { root = createRoot(host); root.render(node); });
const assign = vi.fn();
const realLocation = window.location;

/** A full page load back from the issuer: the marker in the URL, the module's per-load read forgotten. */
const landBack = (marker: "ok" | "failed") => {
  window.history.replaceState(null, "", `/settings/account?reauth=${marker}`);
  resetIssuerReauthForTests();
};

beforeEach(() => {
  sent.length = 0;
  apiFetch.mockReset();
  notifyError.mockClear();
  assign.mockClear();
  issuerReauth = true;
  factors = [];
  sessionStorage.clear();
  window.history.replaceState(null, "", "/settings/account");
  resetIssuerReauthForTests();
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
});

/** Stub the navigation so the start can be observed without leaving the test page. */
function stubNavigation() {
  Object.defineProperty(window, "location", { configurable: true, value: { ...realLocation, href: realLocation.href, pathname: "/settings/account", assign } });
}

interface Screen {
  name: string;
  /** the screen key stored across the redirect */
  screen: string;
  render: () => ReactNode;
  /** open the proof step */
  open: () => void;
  /** the state the panel stores across the redirect */
  saved: string;
  /** the mutation (or path) and the proof it must carry */
  expectSent: () => void;
  /** the panel only renders when the member has a local factor */
  needsFactor?: boolean;
}

const SCREENS: Screen[] = [
  {
    name: "recovery codes", screen: "recovery-codes", needsFactor: true, saved: "",
    render: () => createElement(RecoveryCodesPanel), open: () => click("recovery-mint"),
    expectSent: () => expect(sent).toEqual([{ name: "mint", arg: { issuerReauth: true } }]),
  },
  {
    name: "factor reset", screen: "factors-reset", needsFactor: true, saved: "",
    render: () => createElement(ResetFactorsPanel), open: () => click("factors-reset-open"),
    expectSent: () => expect(sent).toEqual([{ name: "reset", arg: { issuerReauth: true } }]),
  },
  {
    name: "data export", screen: "data-export", saved: "",
    render: () => createElement(DataExportPanel), open: () => click("data-export-request"),
    expectSent: () => expect(sent).toEqual([{ name: "export", arg: { issuerReauth: true } }]),
  },
  {
    name: "SSO link", screen: "connections", saved: JSON.stringify({ id: "c1", action: "link" }),
    render: () => createElement(ConnectionsLinkPanel), open: () => click("connection-link-c1"),
    expectSent: () => expect(sent).toEqual([{ name: "link", arg: { connectionId: "c1", proof: { issuerReauth: true } } }]),
  },
  {
    name: "account deletion", screen: "account-deletion", saved: JSON.stringify({ soleMember: false, confirmSlug: "" }),
    render: () => createElement(DeleteAccountSection), open: () => click("delete-account-open"),
    expectSent: () => {
      expect(apiFetch.mock.calls.map((c) => c[0])).toEqual(["/me/deletion"]);
      expect(JSON.parse(String(apiFetch.mock.calls[0]![2]!.body))).toEqual({ issuerReauth: true });
    },
  },
];

describe("Issuer re-authentication on each screen", () => {
  for (const s of SCREENS) {
    describe(s.name, () => {
      beforeEach(() => { if (s.needsFactor) factors = [{ kind: "totp", confirmedAt: "2026-12-01" }]; });

      it("offers the issuer and starts the redirect, storing the screen", async () => {
        stubNavigation();
        mount(s.render());
        s.open();
        // With a local factor too there is a chooser, and the issuer is one of its choices.
        if (q("recovery-reauth-choices")) click("recovery-reauth-choose-issuer");
        expect(q("recovery-reauth-issuer"), "the issuer method is offered").not.toBeNull();
        apiFetch.mockResolvedValueOnce({ url: "https://accounts.example/authorize?x=1" });
        click("recovery-reauth-issuer-start");
        await flush();
        expect(apiFetch.mock.calls[0]![0]).toBe("/auth/reauth/start");
        expect(JSON.parse(String(apiFetch.mock.calls[0]![2]!.body))).toEqual({ returnTo: "/settings/account" });
        expect(JSON.parse(sessionStorage.getItem("wks.issuerReauth")!)).toEqual({ screen: s.screen, saved: s.saved });
        expect(assign).toHaveBeenCalledWith("https://accounts.example/authorize?x=1");
        expect(sent, "nothing is sent before the trip").toEqual([]);
      });

      it("reopens on reauth=ok and sends only `issuerReauth: true` as proof", async () => {
        sessionStorage.setItem("wks.issuerReauth", JSON.stringify({ screen: s.screen, saved: s.saved }));
        landBack("ok");
        apiFetch.mockResolvedValue({});
        mount(s.render());
        await flush();
        expect(window.location.search, "the marker leaves the address bar").toBe("");
        expect(sessionStorage.getItem("wks.issuerReauth"), "the stash is spent").toBeNull();
        expect(q("recovery-reauth-issuer-note")!.textContent).toBe("account.recoveryReauthIssuerDone");
        click("recovery-reauth-submit");
        await flush();
        s.expectSent();
      });

      it("reports reauth=failed and sends nothing", async () => {
        sessionStorage.setItem("wks.issuerReauth", JSON.stringify({ screen: s.screen, saved: s.saved }));
        landBack("failed");
        mount(s.render());
        await flush();
        expect(notifyError).toHaveBeenCalled();
        expect(q("recovery-reauth-submit")).toBeNull();
        expect(sent).toEqual([]);
        expect(apiFetch).not.toHaveBeenCalled();
      });

      it("is not offered to members who did not sign in through the issuer", () => {
        issuerReauth = false;
        factors = [{ kind: "totp", confirmedAt: "2026-12-01" }];
        mount(s.render());
        s.open();
        expect(q("recovery-reauth-issuer")).toBeNull();
        expect(q("recovery-reauth-choose-issuer")).toBeNull();
      });
    });
  }

  it("leaves a return meant for another panel untouched", async () => {
    sessionStorage.setItem("wks.issuerReauth", JSON.stringify({ screen: "data-export", saved: "" }));
    landBack("ok");
    mount(createElement(ConnectionsLinkPanel));
    await flush();
    expect(q("recovery-reauth")).toBeNull();
    expect(JSON.parse(sessionStorage.getItem("wks.issuerReauth")!).screen).toBe("data-export");
  });

  it("SSO unlink comes back to the same row and action", async () => {
    sessionStorage.setItem("wks.issuerReauth", JSON.stringify({ screen: "connections", saved: JSON.stringify({ id: "c1", action: "unlink" }) }));
    landBack("ok");
    mount(createElement(ConnectionsLinkPanel));
    await flush();
    click("recovery-reauth-submit");
    await flush();
    expect(sent).toEqual([{ name: "unlink", arg: { connectionId: "c1", proof: { issuerReauth: true } } }]);
  });

  it("ignores stored state when the URL has no reauth marker", async () => {
    sessionStorage.setItem("wks.issuerReauth", JSON.stringify({ screen: "data-export", saved: "" }));
    mount(createElement(DataExportPanel));
    await flush();
    expect(q("recovery-reauth")).toBeNull();
  });
});

describe("Issuer re-authentication copy", () => {
  const dir = resolve(import.meta.dirname, "../i18n/locales");
  const LANGS = ["en", "ja", "de", "fr", "es", "it", "nl", "pt-BR", "ru", "uk", "zh-Hans", "ko"];
  const load = (l: string) => JSON.parse(readFileSync(resolve(dir, `${l}.json`), "utf8")) as { account: Record<string, string> };
  const KEYS = ["recoveryReauthIssuer", "recoveryReauthIssuerStart", "recoveryReauthIssuerHint", "recoveryReauthIssuerDone",
    "recoveryReauthIssuerFailed", "sessionDoorAccount", "sessionDoorAccountFactor"];
  const en = load("en");

  it("is translated in every locale with the same placeholders", () => {
    const slots = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort().join(",");
    for (const l of LANGS) {
      const d = load(l);
      for (const k of KEYS) {
        expect(d.account[k], `${l} ${k}`).toBeTruthy();
        expect(slots(d.account[k]!), `${l} ${k}`).toBe(slots(en.account[k]!));
        if (l !== "en") expect(d.account[k], `${l} ${k} translated`).not.toBe(en.account[k]);
      }
    }
  });

  it("uses 認証 in Japanese, with the button もう一度認証します", () => {
    const ja = load("ja").account;
    expect(ja.recoveryReauthIssuerStart).toBe("もう一度認証します");
    expect(ja.recoveryReauthIssuerHint).toContain("認証");
  });
});

describe("Session list sign-in method labels", () => {
  it("labels `account` and `account+factor` separately from federated", async () => {
    const { sessionDoorKey } = await import("./SessionsPanel");
    expect(sessionDoorKey("account")).toBe("account.sessionDoorAccount");
    expect(sessionDoorKey("account+factor")).toBe("account.sessionDoorAccountFactor");
    expect(new Set(["local", "local+factor", "federated", "operator", "account", "account+factor"]
      .map((d) => sessionDoorKey(d as never))).size, "six sign-in methods, six labels").toBe(6);
  });
});

describe("data export on a server that sends no mail", () => {
  afterEach(() => { mail.off = false; });
  it.each([[true, "dataExport.hintNoMail"], [false, "dataExport.hint"]] as const)("promises mail only when it works (mail off: %s)", (off, key) => {
    mail.off = off;
    mount(createElement(DataExportPanel));
    expect(q("data-export-hint")!.textContent).toBe(key);
  });
});
