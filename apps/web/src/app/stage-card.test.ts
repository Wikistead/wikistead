// @vitest-environment happy-dom
// The sign-in card describes the current stage: once a second factor is required, the password
// instructions and other sign-in options are hidden (pressing one would restart sign-in).
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, useEffect, act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
let lang = "en";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    // Interpolate, since the sign-in title includes the product name.
    t: (k: string, v?: Record<string, string>) =>
      (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: lang },
  }),
}));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: { productName: "Wikistead" } }) }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { methods: ["local", "oidc"], connections: [
    { id: "local", kind: "local", label: null, brand: null },
    { id: "g", kind: "oidc", label: "Acme SSO", brand: null },
    { id: "h", kind: "oidc", label: "Second SSO", brand: null },
  ] } }),
}));

// The stubbed form reports the stage to its host via `onStage`.
let reported: "required" | "enrolment-required" | null = null;
vi.mock("./LocalLoginForm", () => ({
  LocalLoginForm: ({ onStage }: { onStage?: (s: "required" | "enrolment-required" | null) => void }) => {
    useEffect(() => onStage?.(reported), []);
    return createElement("div", { "data-testid": "stub-form" }, "FORM");
  },
}));

const { FactorStep } = await import("./FactorStep");
const { LoginScreen, RecoveryScreen } = await import("./LoginScreen");

// Compare text content, since HTML escapes the apostrophe in the English title.
const step = (stage: "required" | "enrolment-required", kinds: string[]) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(FactorStep, { stage, kinds, recovery: true, returnTo: "/" }));
  return host.textContent ?? "";
};

function textOf(el: () => unknown): string {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(el as never)); });
  const text = host.textContent ?? "";
  act(() => root.unmount());
  host.remove();
  return text;
}

afterEach(() => { lang = "en"; reported = null; });

describe("sign-in card copy follows the current stage", () => {
  for (const l of ["en", "ja"]) {
    it(`the second-factor step shows its own title, not the password text (${l})`, () => {
      lang = l;
      const html = step("required", ["totp", "passkey"]);
      expect(html).toContain(copy("auth.factorTitle"));
      expect(html).toContain(copy("auth.factorBody"));
      expect(html, "password instruction still shown in the second-factor step")
        .not.toContain(copy("auth.recoveryBody"));
    });
  }

  it("shows the title for a member with a single factor", () => {
    const html = step("required", ["totp"]);
    expect(html).toContain(copy("auth.factorTitle"));
    expect(html).toContain(copy("auth.factorCode"));
  });

  it("shows the enrolment title during enrolment", () => {
    const html = step("enrolment-required", ["totp"]);
    expect(html).toContain(copy("auth.factorEnrolTitle"));
    expect(html).not.toContain(copy("auth.factorTitle"));
  });

  it("recovery card hides the password instruction during a factor stage", () => {
    reported = null;
    const before = textOf(() => RecoveryScreen());
    expect(before, "password instruction shown before the factor stage").toContain(copy("auth.recoveryBody"));

    reported = "required";
    const during = textOf(() => RecoveryScreen());
    expect(during).not.toContain(copy("auth.recoveryBody"));
    expect(during).not.toContain(copy("auth.recoveryTitle"));
    expect(during, "form still rendered").toContain("FORM");
  });

  it("sign-in card hides other sign-in options during a factor stage", () => {
    reported = null;
    const before = textOf(() => LoginScreen());
    expect(before).toContain("Acme SSO");
    expect(before, "second SSO button shown").toContain("Second SSO");

    reported = "required";
    const during = textOf(() => LoginScreen());
    // Pressing one of these would restart sign-in and discard the pending factor challenge.
    expect(during, "connection button still shown").not.toContain("Acme SSO");
    expect(during).not.toContain("Second SSO");
    expect(during, "divider still shown").not.toContain(copy("auth.or"));
    expect(during).not.toContain("Sign in to Wikistead");
    expect(during).toContain("FORM");
  });
});
