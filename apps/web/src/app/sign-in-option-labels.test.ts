// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
let lang = "en";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

type Conn = { id: string; kind: string; label: string | null; brand: string | null };
let connections: Conn[] = [];

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) =>
      (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: lang },
  }),
}));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: { productName: "Wikistead" } }) }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { methods: connections.map((c) => c.kind), connections } }),
}));

const { LoginScreen } = await import("./LoginScreen");

/** The rendered screen, and the buttons on it that start a way in. */
function waysIn(): { texts: string[]; screen: string } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(LoginScreen)); });
  const texts = Array.from(host.querySelectorAll("button"))
    // Icon-only toggles have no text; "forgot your password" starts a reset, which is no sign-in.
    .filter((b) => (b.getAttribute("data-testid") ?? "") !== "login-local-forgot")
    .map((b) => (b.textContent ?? "").trim())
    .filter((s) => s !== "");
  const screen = host.textContent ?? "";
  act(() => root.unmount());
  host.remove();
  return { texts, screen };
}

const local: Conn = { id: "local", kind: "local", label: null, brand: null };
const nameless: Conn = { id: "c1", kind: "oidc", label: null, brand: null };
const named: Conn = { id: "c2", kind: "oidc", label: "Acme SSO", brand: null };
const preset: Conn = { id: "c3", kind: "oidc", label: null, brand: "google" };
const saml: Conn = { id: "c4", kind: "saml", label: null, brand: null };
const platform: Conn = { id: "platform", kind: "platform", label: null, brand: null };

// Every connection kind, alone and in combination.
const SHAPES: [string, Conn[]][] = [
  ["a nameless connection beside the password form", [nameless, local]],
  ["a named connection beside the password form", [named, local]],
  ["a preset beside the password form", [preset, local]],
  ["SAML beside the password form", [saml, local]],
  ["the platform account beside the password form", [platform, local]],
  ["a nameless connection beside SAML", [nameless, saml]],
  ["every kind at once", [nameless, named, preset, saml, platform, local]],
];

afterEach(() => { lang = "en"; connections = []; });

describe("sign-in options have distinct labels", () => {
  for (const [what, list] of SHAPES) {
    for (const l of ["en", "ja"]) {
      it(`${what} (${l})`, () => {
        lang = l; connections = list;
        const { texts } = waysIn();
        expect(texts.length, "no sign-in options rendered").toBeGreaterThan(1);
        const dupes = texts.filter((s, i) => texts.indexOf(s) !== i);
        expect(dupes, `duplicate sign-in labels: ${texts.join(" | ")}`).toEqual([]);
      });
    }
  }

  // Two unnamed connections share the generic label. Names are required at creation, so only
  // older rows can hit this, and the admin screen asks for them to be named.
  it("two unnamed legacy connections share a label until one is named", () => {
    connections = [nameless, { ...nameless, id: "c9" }, local];
    const both = waysIn().texts;
    expect(both.filter((s, i) => both.indexOf(s) !== i),
      "two unnamed connections both show the generic label")
      .toEqual([copy("auth.signInSso")]);

    connections = [nameless, { ...nameless, id: "c9", label: "Corp IdP" }, local];
    const oneNamed = waysIn().texts;
    expect(oneNamed.filter((s, i) => oneNamed.indexOf(s) !== i)).toEqual([]);
  });

  it("named connections show their own names", () => {
    connections = [named, { id: "c5", kind: "oidc", label: "Corp IdP", brand: null }, local];
    const { screen, texts } = waysIn();
    expect(screen).toContain("Acme SSO");
    expect(screen).toContain("Corp IdP");
    expect(texts.filter((s, i) => texts.indexOf(s) !== i)).toEqual([]);
  });
});

describe("labels describe the sign-in method", () => {
  for (const l of ["en", "ja"]) {
    it(`a nameless connection reads as SSO and the form as email (${l})`, () => {
      lang = l; connections = [nameless, local];
      const { screen } = waysIn();
      expect(screen).toContain(copy("auth.signInSso"));
      expect(screen).toContain(copy("auth.signInLocal"));
    });
  }

  it("no sign-in option uses the bare \"Sign in\" label", () => {
    // `auth.signIn` is still used elsewhere (reset card, page title), just not on these buttons.
    connections = [nameless, named, preset, saml, platform, local];
    const { texts } = waysIn();
    expect(texts).not.toContain(copy("auth.signIn"));
  });

  it("does not show the issuer host", () => {
    // The login page is public, and the issuer host would reveal the organisation's identity provider.
    connections = [{ ...nameless, ...({ issuer: "https://login.acme.example" } as object) }, local];
    const { screen } = waysIn();
    expect(screen).not.toContain("acme.example");
  });
});
