// @vitest-environment happy-dom
//
// Login-screen behaviour on the rendered card:
//   - providers render as a stack of full buttons (up to VISIBLE_BUTTONS) and only the rest fold, so a
//     Microsoft user on a Google-first tenant does not have to open a disclosure; "or" separates the
//     stack from the password form.
//   - the SSO-exempt admin link is named as itself, and is shown on error=access as well as
//     idp_unavailable (a misconfigured but reachable IdP). It never shows at rest.
//   - the password form has visible labels, a show-password toggle, and names its method.
//   - `error=not_member` reads as "not a member here, ask for an invite".
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
const copy = (key: string, lang = "en"): string => lookup(bundles[lang], key) as string;

type Conn = { id: string; kind: string; label: string | null; brand: string | null };
let connections: Conn[] = [];

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) => (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: "en" },
  }),
}));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: { productName: "Wikistead" } }) }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { methods: connections.map((c) => c.kind), connections } }),
}));

const { LoginScreen, VISIBLE_BUTTONS } = await import("./LoginScreen");

let host: HTMLDivElement;
let root: Root;
function render(search = ""): HTMLDivElement {
  window.history.replaceState(null, "", `/login${search}`);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(createElement(LoginScreen)); });
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  window.history.replaceState(null, "", "/");
});

const local: Conn = { id: "local", kind: "local", label: null, brand: null };
const oidc = (n: number, brand: string | null = null): Conn => ({ id: `c${n}`, kind: "oidc", label: brand ? null : `IdP ${n}`, brand });
const buttonsIn = (el: Element) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('[data-testid="login-buttons"] > button')).map((b) => (b.textContent ?? "").trim());

describe("providers are a stack of full buttons, folding only past the cap", () => {
  it("renders Google and Microsoft as full buttons", () => {
    connections = [oidc(1, "google"), oidc(2, "microsoft"), local];
    const el = render();
    expect(buttonsIn(el)).toEqual(["Continue with Google", "Continue with Microsoft"]);
    expect(el.querySelector('[data-testid="login-more"]'), "two providers fold nothing").toBeNull();
  });

  it(`keeps exactly ${VISIBLE_BUTTONS} visible and folds the rest in order`, () => {
    connections = [1, 2, 3, 4, 5, 6].map((n) => oidc(n));
    const el = render();
    expect(buttonsIn(el)).toEqual(["IdP 1", "IdP 2", "IdP 3", "IdP 4"]);
    const fold = el.querySelector('[data-testid="login-more"]')!;
    expect(fold, "the fifth and sixth fold").not.toBeNull();
    expect(Array.from(fold.querySelectorAll("button")).map((b) => b.textContent?.trim())).toEqual(["IdP 5", "IdP 6"]);
  });

  it("'or' separates the stack from the password form, in the tenant's order either way", () => {
    connections = [oidc(1, "google"), local];
    let el = render();
    const card = el.querySelector('[data-testid="login-card"]')!;
    const order = (c: Element) => ["login-buttons", "auth-or", "login-local"].map((id) => {
      const node = c.querySelector(`[data-testid="${id}"]`);
      expect(node, id).not.toBeNull();
      return Array.from(c.querySelectorAll("[data-testid]")).indexOf(node!);
    });
    const buttonsFirst = order(card);
    expect(buttonsFirst).toEqual([...buttonsFirst].sort((a, b) => a - b));
    act(() => root.unmount()); host.remove();

    connections = [local, oidc(1, "google")];
    el = render();
    const [b, or, form] = order(el.querySelector('[data-testid="login-card"]')!);
    expect(form, "the form leads when the tenant puts it first").toBeLessThan(or!);
    expect(or).toBeLessThan(b!);
  });

  it("has no divider when only one group is shown", () => {
    connections = [local];
    expect(render().querySelector('[data-testid="auth-or"]')).toBeNull();
    act(() => root.unmount()); host.remove();
    connections = [oidc(1)];
    expect(render().querySelector('[data-testid="auth-or"]')).toBeNull();
  });
});

describe("the SSO-exempt admin link", () => {
  it("is not linked at rest, even on a card with providers and no password", () => {
    connections = [oidc(1, "google")];
    expect(render().querySelector('[data-testid="login-recovery-link"]')).toBeNull();
  });

  it.each(["idp_unavailable", "access"])("is linked inside the error band on error=%s, with its own name", (kind) => {
    connections = [oidc(1)];
    const el = render(`?error=${kind}`);
    const link = el.querySelector('[data-testid="login-recovery-link"]');
    expect(link?.getAttribute("href")).toBe("/login/recovery");
    expect(link?.textContent).toBe(copy("auth.recoveryLink"));
    expect(el.querySelector('[data-testid="login-error"]')!.contains(link)).toBe(true);
    expect(copy("auth.recoveryLink"), "not the fold's label").not.toBe(copy("auth.moreWays"));
  });

  it("is not linked on the other failures", () => {
    connections = [oidc(1)];
    expect(render("?error=seat_full").querySelector('[data-testid="login-recovery-link"]')).toBeNull();
  });
});

describe("the password form", () => {
  it("labels both fields visibly, offers a show-password toggle, and names its method", () => {
    connections = [local];
    const el = render();
    const id = el.querySelector<HTMLInputElement>('[data-testid="login-local-identifier"]')!;
    const pw = el.querySelector<HTMLInputElement>('[data-testid="login-local-password"]')!;
    for (const input of [id, pw]) {
      const label = el.querySelector(`label[for="${input.id}"]`);
      expect(label, `a visible label for ${input.getAttribute("data-testid")}`).not.toBeNull();
    }
    expect(el.querySelector(`label[for="${id.id}"]`)!.textContent).toBe(copy("auth.localIdentifier"));
    expect(el.querySelector(`label[for="${pw.id}"]`)!.textContent).toBe(copy("auth.localPassword"));
    expect(pw.type).toBe("password");
    const toggle = el.querySelector<HTMLButtonElement>('[data-testid="login-local-password-toggle"]')!;
    expect(toggle.type, "the toggle never submits").toBe("button");
    act(() => { toggle.click(); });
    expect(pw.type).toBe("text");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector('[data-testid="login-local-submit"]')!.textContent).toBe(copy("auth.signInLocal"));
    expect(copy("auth.signInLocal", "ja")).toBe("パスワードでサインイン");
  });
});

describe("not_member", () => {
  it("says the account is not a member here and to ask for an invitation", () => {
    connections = [oidc(1)];
    const band = render("?error=not_member").querySelector('[data-testid="login-error"]');
    expect(band?.textContent).toContain(copy("auth.errorNotMember"));
    expect(copy("auth.errorNotMember", "ja")).toBe("このワークスペースのメンバーではありません。管理者に招待を依頼してください。");
  });
});

// The account issuer's sign-in did not carry the second factor the workspace requires, even after the step-up.
describe("second_factor_required", () => {
  it("says the workspace requires two-factor authentication and where to set it up", () => {
    connections = [oidc(1)];
    const band = render("?error=second_factor_required").querySelector('[data-testid="login-error"]');
    expect(band?.textContent).toContain(copy("auth.errorSecondFactorRequired"));
    expect(band?.textContent).not.toContain(copy("auth.errorAccess"));
    expect(copy("auth.errorSecondFactorRequired", "ja")).toContain("2 要素認証が必要です");
  });
});

// The server sends not_member to the authenticated person and hands their asserted address to this
// browser through /auth/login-notice. The card names the account and offers the retry, and the
// break-glass link stays (an exempt admin whose subject stopped mapping lands here).
describe("not_member names the signed-in account and offers another one", () => {
  it("shows the IdP address, a switch-account action and the recovery link", async () => {
    connections = [oidc(1)];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/auth/login-notice")) {
        return new Response(JSON.stringify({ email: "me@personal.test", name: null, switchAccountUrl: "/auth/login?switchAccount=1&returnTo=%2F&connection=c1" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    try {
      const el = render("?error=not_member");
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(el.querySelector('[data-testid="login-not-member-account"]')?.textContent).toContain("me@personal.test");
      expect(el.querySelector('[data-testid="login-switch-account"]')?.textContent).toContain(copy("auth.switchAccount"));
      expect(el.querySelector('[data-testid="login-recovery-link"]')).not.toBeNull();
      expect(copy("auth.switchAccount", "ja")).toBe("別のアカウントでサインイン");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("without a notice (a typed URL) it shows only the sentence: no address, no retry", async () => {
    connections = [oidc(1)];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
    try {
      const el = render("?error=not_member");
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(el.querySelector('[data-testid="login-not-member-account"]')).toBeNull();
      expect(el.querySelector('[data-testid="login-switch-account"]')).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
