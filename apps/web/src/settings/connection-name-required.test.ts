// @vitest-environment happy-dom
// A connection without a preset requires a name. Nameless rows get no migration UI; the name field's
// placeholder shows the sign-in screen's wording instead.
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

type Row = { id: string; kind: "oidc"; issuer: string; clientId: string; hasSecret: boolean; scopes: string
  redirectUri: string; enabled: boolean; sort: number; label: string | null; preset: string | null
  trustGroups: boolean; subjectPrefix: string | null; groupsClaim: string | null
  mcpEnabled: boolean; mcpEnforceable: boolean };

const row = (over: Partial<Row>): Row => ({
  id: "c1", kind: "oidc", issuer: "https://login.acme.example", clientId: "cid", hasSecret: true,
  scopes: "openid email profile", redirectUri: "", enabled: true, sort: 0, label: null, preset: null,
  trustGroups: false, subjectPrefix: "wcabc_", groupsClaim: null, mcpEnabled: false, mcpEnforceable: true,
  ...over,
});

let rows: Row[] = [];

// The test sign-in hooks need a QueryClient and a session this harness does not mount.
vi.mock("../data/signInTestApi", () => ({ useStartSignInTest: () => ({ mutate: () => {}, isPending: false }), useSignInTestRefresh: () => {} }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) =>
      (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: lang },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./AdminSamlSection", () => ({
  AdminSamlSection: () => null,
  samlSectionState: () => ({ kind: "hidden" as const }),
}));
vi.mock("../ui/MemberSearchInput", () => ({ MemberSearchInput: () => null }));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead", SIGN_IN_RECOVERY_GUIDE: "https://docs.example/admin/sign-in-methods/#recovery" }));
const noopMutation = () => ({ mutate: vi.fn(), isPending: false });
const noQuery = () => ({ data: undefined });
// Every hook the section uses, stubbed explicitly so a new hook fails instead of returning undefined.
vi.mock("../data/queries", () => ({
  useAdminConnections: () => ({ data: rows, isLoading: false }),
  useCreateConnection: noopMutation,
  useUpdateConnection: noopMutation,
  useDeleteConnection: noopMutation,
  useReorderConnections: noopMutation,
  useLoginMethods: noQuery,
  useUpdatePlatformLogin: noopMutation,
  useUpdateLocalLogin: noopMutation,
  useTenantSaml: noQuery,
  useUpdateTenantSaml: noopMutation,
  useTestTenantOidc: noopMutation,
  useUpdateSsoRequired: noopMutation,
  useUpdateSecondFactorRequired: noopMutation,
  useUpdateSecondFactorStance: noopMutation,
  useStanceImpact: noQuery,
  useSsoExemptions: noQuery,
  useGrantSsoExemption: noopMutation,
  useRevokeSsoExemption: noopMutation,
  useTenantMemberCandidates: noQuery,
  useTenantMemberNames: () => new Map<string, string>(),
}));

afterEach(() => { lang = "en"; rows = []; });

/** Render the section and hand back its DOM. */
function render(): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(Section)); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

const { AdminSignInMethodsSection: Section } = await import("./AdminSignInMethodsSection");

describe("Connection name", () => {
  it("shows no notice or badge for a nameless row", () => {
    rows = [row({ id: "old", label: null })];
    const { host, unmount } = render();
    expect(host.querySelector('[data-testid="admin-connections-unnamed-notice"]')).toBeNull();
    expect(host.querySelector('[data-testid="admin-connection-unnamed-old"]')).toBeNull();
    expect(host.querySelector('[data-testid="admin-connection-label-required-old"]')).toBeNull();
    unmount();
  });

  it("uses the sign-in button wording as the name placeholder", () => {
    rows = [row({ id: "c1", label: "Acme SSO" })];
    const { host, unmount } = render();
    act(() => { (host.querySelector('[data-testid="admin-connection-edit-c1"]') as HTMLElement).click(); });
    const input = host.querySelector('[data-testid="oidc-label"]') as HTMLInputElement;
    const words = copy("auth.signInSso");
    expect(words, "auth.signInSso exists").toBeTruthy();
    expect(input.placeholder).toBe(words);
    unmount();
  });

  it("still lists a nameless row with its toggle", () => {
    rows = [row({ id: "old", label: null })];
    const { host, unmount } = render();
    expect(host.querySelector('[data-testid="admin-connection-old"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="admin-connection-enabled-old"]')).not.toBeNull();
    unmount();
  });

  it("will not save a row without a preset until it has a name", () => {
    // The server also rejects a missing name.
    rows = [row({ id: "old", label: null })];
    const { host, unmount } = render();
    act(() => { (host.querySelector('[data-testid="admin-connection-edit-old"]') as HTMLElement).click(); });
    expect((host.querySelector('[data-testid="oidc-save"]') as HTMLButtonElement).disabled).toBe(true);

    const input = host.querySelector('[data-testid="oidc-label"]') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "Acme SSO");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect((host.querySelector('[data-testid="oidc-save"]') as HTMLButtonElement).disabled).toBe(false);
    unmount();
  });

  it("offers no name field for a preset row and saves without one", () => {
    // Presets use fixed branding and the server rejects a label on them.
    rows = [row({ id: "g", label: null, preset: "google" })];
    const { host, unmount } = render();
    act(() => { (host.querySelector('[data-testid="admin-connection-edit-g"]') as HTMLElement).click(); });
    expect(host.querySelector('[data-testid="oidc-label"]')).toBeNull();
    expect((host.querySelector('[data-testid="oidc-save"]') as HTMLButtonElement).disabled).toBe(false);
    unmount();
  });

  it("has no migration copy and does not call the name optional", () => {
    const bundle = bundles as Record<string, { adminConnections: Record<string, string> }>;
    for (const l of ["en", "ja"]) {
      const conn = bundle[l]!.adminConnections;
      for (const k of ["unnamedNotice", "unnamedBadge", "labelRequired"]) {
        expect(Object.keys(conn), `adminConnections.${k} must not exist (${l})`).not.toContain(k);
      }
      // `labelField` is the visible label above the name input.
      expect(Object.keys(conn), `adminConnections.labelField exists in ${l}`).toContain("labelField");
      expect(conn.labelField, `the ${l} label does not say optional`).not.toMatch(/optional|任意/);
    }
  });
});
