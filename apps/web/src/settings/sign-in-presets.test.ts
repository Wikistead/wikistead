// @vitest-environment happy-dom
// The "add a sign-in method" flow: named providers with their own steps, input normalised to the
// exact issuer, field-level errors, and SAML in the same picker (locked without the plan, absent without the SAML routes).
// Renders the real sections with data hooks stubbed.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { apiErrorFrom } from "../data/apiClient";
import {
  PRESETS, normalizeAuthelia, normalizeAuthentik, normalizeCustomIssuer, normalizeKeycloak, normalizeOkta, normalizeOneLogin,
} from "./sign-in-presets";
import { lookup } from "../test/catalog";

const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8"));
const copy = (key: string): string => lookup(en, key) as string;

type SamlQ = { isPending: boolean; isError: boolean; error: unknown; data?: unknown };
let samlQ: SamlQ = { isPending: false, isError: false, error: null, data: null };
let ssoRequired = false;
const create = vi.fn();
const notify = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock("../data/signInTestApi", () => ({ useStartSignInTest: () => ({ mutate: () => {}, isPending: false }), useSignInTestRefresh: () => {} }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) => (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: "en" },
  }),
}));
vi.mock("../ui/toast", () => ({ notify }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("../data/exportApi", () => ({ downloadSamlSpMetadata: vi.fn(async () => true) }));
vi.mock("../ui/MemberSearchInput", () => ({ MemberSearchInput: () => null }));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead", SIGN_IN_RECOVERY_GUIDE: "https://docs.example/recovery" }));
const noopMutation = () => ({ mutate: vi.fn(), isPending: false });
const noQuery = () => ({ data: undefined });
const state = (over: Record<string, unknown> = {}) => ({ inCeiling: true, configured: true, selected: true, effective: true, ...over });
vi.mock("../data/queries", () => ({
  useAdminConnections: () => ({ data: [], isLoading: false }),
  useCreateConnection: () => ({ mutate: create, isPending: false }),
  useUpdateConnection: noopMutation, useDeleteConnection: noopMutation, useReorderConnections: noopMutation,
  useLoginMethods: () => ({
    data: {
      methods: {
        "tenant-oidc": state(), "platform-oidc": state({ configured: false }),
        saml: { ...state({ configured: false, selected: false, effective: false }), entitled: true }, local: state(),
      },
      ssoRequired: { selected: ssoRequired, biting: ssoRequired },
      canManageStance: true, oidcConnectionCap: 10,
    },
  }),
  useUpdatePlatformLogin: noopMutation, useUpdateLocalLogin: noopMutation,
  useTenantSaml: () => samlQ,
  useUpdateTenantSaml: noopMutation, useImportSamlMetadata: noopMutation,
  useTestTenantOidc: noopMutation, useUpdateSsoRequired: noopMutation, useUpdateSecondFactorRequired: noopMutation,
  useUpdateSecondFactorStance: noopMutation, useStanceImpact: noQuery, useSsoExemptions: () => ({ data: [] }),
  useGrantSsoExemption: noopMutation, useRevokeSsoExemption: noopMutation, useTenantMemberCandidates: () => ({ candidates: [] }),
  useTenantMemberNames: () => new Map<string, string>(),
  useEntitlements: () => ({ data: { requiredPlans: { samlSso: "team" } } }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
}));
// The upgrade link is a router Link; this harness has no router, so it is drawn as a plain anchor.
vi.mock("react-router-dom", () => ({ Link: ({ to, children, ...rest }: { to: string; children: unknown }) => createElement("a", { href: to, ...rest }, children as never) }));

const { AdminSignInMethodsSection: Section } = await import("./AdminSignInMethodsSection");

const NOT_MOUNTED: SamlQ = { isPending: false, isError: true, error: apiErrorFrom(404, "/admin/saml", { message: "Not Found" }) };
const LOCKED: SamlQ = { isPending: false, isError: true, error: apiErrorFrom(403, "/admin/saml", { code: "saml_not_entitled", upgrade: true, message: "x" }) };
const ENTITLED: SamlQ = { isPending: false, isError: false, error: null, data: null };
const CONFIGURED: SamlQ = { isPending: false, isError: false, error: null, data: {
  idpEntityId: "https://idp.example/meta", ssoUrl: "https://idp.example/sso", spEntityId: "", acsUrl: "",
  attrEmail: null, attrName: null, attrGroups: null, enabled: true, hasCert: true, trustEmail: false, lastTestSucceededAt: null,
} };

const $ = (root: ParentNode, id: string) => root.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (el: HTMLElement | null) => { expect(el, "the element to click exists").not.toBeNull(); act(() => { el!.click(); }); };
const type = (el: HTMLElement | null, value: string) => {
  const input = el as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
};
let cleanup: (() => void) | null = null;
function render(q: SamlQ) {
  samlQ = q;
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(Section)); });
  cleanup = () => { act(() => root.unmount()); host.remove(); };
  return host;
}
afterEach(() => { cleanup?.(); cleanup = null; create.mockReset(); notify.error.mockReset(); ssoRequired = false; });

describe("turns the shortest input into the exact issuer the IdP publishes", () => {
  it("Authentik keeps its trailing slash, and adds it when it was left off", () => {
    expect(normalizeAuthentik("https://auth.example.com/application/o/wiki")).toBe("https://auth.example.com/application/o/wiki/");
    expect(normalizeAuthentik("auth.example.com/application/o/wiki/")).toBe("https://auth.example.com/application/o/wiki/");
    expect(normalizeAuthentik("https://auth.example.com/application/o/wiki/.well-known/openid-configuration"))
      .toBe("https://auth.example.com/application/o/wiki/");
    expect(normalizeAuthentik("https://auth.example.com/"), "the bare host is not an issuer").toBeNull();
  });
  it("Keycloak drops a trailing slash and keeps a legacy /auth prefix", () => {
    expect(normalizeKeycloak("https://kc.example.com/realms/acme/")).toBe("https://kc.example.com/realms/acme");
    expect(normalizeKeycloak("https://kc.example.com/auth/realms/acme")).toBe("https://kc.example.com/auth/realms/acme");
    expect(normalizeKeycloak("https://kc.example.com/realms/acme/.well-known/openid-configuration")).toBe("https://kc.example.com/realms/acme");
    expect(normalizeKeycloak("https://kc.example.com")).toBeNull();
  });
  it("Okta takes the bare domain, or a custom authorization server", () => {
    expect(normalizeOkta("acme.okta.com")).toBe("https://acme.okta.com");
    expect(normalizeOkta("https://acme.okta.com/oauth2/default/")).toBe("https://acme.okta.com/oauth2/default");
    expect(normalizeOkta("https://acme.okta.com/app/xyz")).toBeNull();
  });
  it("OneLogin takes the subdomain alone", () => {
    expect(normalizeOneLogin("acme")).toBe("https://acme.onelogin.com/oidc/2");
    expect(normalizeOneLogin("https://acme.onelogin.com")).toBe("https://acme.onelogin.com/oidc/2");
    expect(normalizeOneLogin("https://acme.example.com/oidc/2")).toBeNull();
  });
  it("Authelia and a custom issuer", () => {
    expect(normalizeAuthelia("https://auth.example.com/")).toBe("https://auth.example.com");
    expect(normalizeCustomIssuer("https://idp.example.com/")).toBe("https://idp.example.com/");
    expect(normalizeCustomIssuer("idp.example.com"), "a custom issuer is taken as typed, scheme included").toBeNull();
  });
  it("every preset links its documentation and has steps", () => {
    for (const p of PRESETS) {
      expect(p.docs, p.id).toMatch(/^https:\/\//);
      expect(p.steps.length, p.id).toBeGreaterThan(0);
    }
  });
});

describe("the provider picker", () => {
  it("every preset tile shows a brand svg icon or an initial tile", () => {
    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    let scanned = 0;
    for (const p of PRESETS) {
      const icon = $(host, `sign-in-preset-icon-${p.id}`);
      expect(icon, `${p.id} has an icon slot`).not.toBeNull();
      expect(icon!.getAttribute("aria-hidden"), `${p.id} icon is decorative`).toBe("true");
      const kind = icon!.getAttribute("data-icon");
      if (kind === "svg") expect(icon!.querySelector("svg"), `${p.id} svg`).not.toBeNull();
      else {
        expect(kind, `${p.id} icon kind`).toBe("initial");
        expect(icon!.textContent!.length, `${p.id} initial`).toBe(1);
      }
      scanned++;
    }
    expect(scanned).toBe(PRESETS.length);
    expect(scanned).toBeGreaterThan(10);
    // Brand paths are real data and are never empty strings.
    for (const id of ["google", "okta", "authentik", "keycloak", "authelia"]) {
      expect($(host, `sign-in-preset-icon-${id}`)!.querySelector("path")!.getAttribute("d")!.length).toBeGreaterThan(50);
    }
  });

  it("shows OIDC providers only, with no SAML tile or row, when there are no SAML routes", () => {
    const host = render(NOT_MOUNTED);
    click($(host, "admin-connection-add"));
    expect($(host, "sign-in-preset-authentik")).not.toBeNull();
    expect($(host, "sign-in-preset-okta-saml"), "a build without SAML does not offer it").toBeNull();
    expect($(host, "sign-in-method-saml")).toBeNull();
  });

  it("locks SAML tiles that explain the plan when SAML routes exist without the plan", () => {
    const host = render(LOCKED);
    expect($(host, "sign-in-method-saml"), "the row is drawn").not.toBeNull();
    expect($(host, "sign-in-method-blocked")!.textContent).toContain(copy("upgrade.needsPlan").replace("{{plan}}", copy("billing.plan_team")));
    expect($(host, "sign-in-method-saml-upgrade")!.getAttribute("href"), "the row carries the way to change plan").toBe("/admin/billing");
    click($(host, "admin-connection-add"));
    const tile = $(host, "sign-in-preset-okta-saml");
    expect(tile!.hasAttribute("data-locked")).toBe(true);
    expect($(host, "sign-in-preset-locked-okta-saml")).not.toBeNull();
    click(tile);
    expect($(host, "sign-in-preset-saml-upgrade"), "the explanation opens").not.toBeNull();
    expect($(host, "sign-in-preset-okta-saml"), "and the tile is still there").not.toBeNull();
    // Pressing the row itself opens the same explanation, and the row stays.
    click($(host, "sign-in-method-saml-edit"));
    expect($(host, "sign-in-method-saml")).not.toBeNull();
    expect($(host, "saml-upgrade")).not.toBeNull();
  });

  it("opens the SAML row with its field names for an entitled SAML provider", () => {
    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-entra-saml"));
    expect($(host, "admin-connection-form"), "the picker closed").toBeNull();
    const guide = $(host, "preset-guide-entra-saml")!;
    expect(guide, "the Entra steps are open").not.toBeNull();
    expect(guide.textContent).toContain("Identifier (Entity ID)");
    expect(guide.textContent).toContain("Reply URL (Assertion Consumer Service URL)");
    expect($(guide, "preset-value-pasteAcs")!.textContent).toBe(`${window.location.origin}/auth/saml/acs`);
    expect($(guide, "preset-value-pasteAcs-copy"), "with a copy button").not.toBeNull();
    expect($(host, "saml-preset-metadata-hint")!.textContent).toBe(copy("signInPresets.metaEntra"));
  });

  it("shows where a configured, enforced SAML row points and keeps its switch and test", () => {
    ssoRequired = true;
    const host = render(CONFIGURED);
    expect($(host, "sign-in-method-saml-detail")!.textContent).toBe("https://idp.example/sso");
    expect($(host, "sign-in-method-saml-toggle")).not.toBeNull();
    expect($(host, "sign-in-method-saml-test-sign-in")).not.toBeNull();
    expect(($(host, "sso-required-toggle") as HTMLElement).getAttribute("aria-checked") ?? "true").toBe("true");
  });
});

describe("an OIDC preset", () => {
  it("adds the issuer's slash for Authentik and prefills the label with the IdP name", () => {
    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-authentik"));
    expect($(host, "preset-value-pasteRedirect")!.textContent).toBe(`${window.location.origin}/auth/callback`);
    type($(host, "admin-connection-issuer"), "https://auth.example.com/application/o/wiki");
    expect($(host, "admin-connection-issuer-resolved")!.textContent).toContain("https://auth.example.com/application/o/wiki/");
    type($(host, "admin-connection-clientid"), "cid");
    click($(host, "admin-connection-save"));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ issuer: "https://auth.example.com/application/o/wiki/", clientId: "cid", label: "Authentik" });
  });

  it("rejects a wrong shape under the field, naming the expected shape", () => {
    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-keycloak"));
    type($(host, "admin-connection-issuer"), "https://kc.example.com");
    click($(host, "admin-connection-save"));
    expect(create).not.toHaveBeenCalled();
    expect($(host, "admin-connection-issuer-error")!.textContent).toContain("https://<keycloak>/realms/<realm>");
    expect($(host, "admin-connection-clientid-error"), "every missing field is named at once").not.toBeNull();
  });

  it("an unreachable issuer comes back under the issuer field, not as a generic toast", () => {
    create.mockImplementation((_b: unknown, o: { onError: (e: unknown) => void }) =>
      o.onError(apiErrorFrom(400, "/admin/oidc-connections", { code: "oidc_unreachable", message: "x" })));
    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-custom-oidc"));
    type($(host, "admin-connection-issuer"), "https://idp.example.com");
    type($(host, "admin-connection-clientid"), "cid");
    type($(host, "admin-connection-label"), "Acme");
    click($(host, "admin-connection-save"));
    expect($(host, "admin-connection-issuer-error")!.textContent).toBe(copy("signInPresets.errUnreachable").replace("{{product}}", "Wikistead"));
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("uses the server presets for Google and Microsoft and validates Entra's tenant ID", () => {

    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-google"));
    expect($(host, "admin-connection-issuer"), "Google's issuer is fixed").toBeNull();
    expect($(host, "admin-connection-label"), "a server preset brings its own branding").toBeNull();
    type($(host, "admin-connection-clientid"), "gid");
    click($(host, "admin-connection-save"));
    expect(create.mock.calls[0]![0]).toMatchObject({ preset: "google", clientId: "gid" });
    expect(create.mock.calls[0]![0]).not.toHaveProperty("issuer");

    click($(host, "sign-in-preset-back"));
    click($(host, "sign-in-preset-microsoft"));
    type($(host, "admin-connection-entra"), "not-a-guid");
    type($(host, "admin-connection-clientid"), "mid");
    click($(host, "admin-connection-save"));
    expect(create).toHaveBeenCalledTimes(1);
    expect($(host, "admin-connection-entra-error")).not.toBeNull();
  });

  it("Authelia gets a client block to paste, with our redirect URI in it", () => {
    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-authelia"));
    expect($(host, "preset-authelia-yaml")!.textContent).toContain(`- '${window.location.origin}/auth/callback'`);
  });

  it("going back returns to the picker", () => {
    const host = render(ENTITLED);
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-okta"));
    click($(host, "sign-in-preset-back"));
    expect($(host, "sign-in-preset-okta")).not.toBeNull();
  });
});
