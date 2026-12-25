// @vitest-environment happy-dom
// `manage_connections` without admin: the fields that decide who a sign-in proves are read-only, and
// the rest of the editor still works. An admin edits everything.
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
let isAdmin = false;
const update = vi.fn();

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
  useUpdateConnection: () => ({ mutate: update, isPending: false }),
  useDeleteConnection: noopMutation,
  useReorderConnections: noopMutation,
  useLoginMethods: () => ({ data: { canManageStance: isAdmin, methods: undefined } }),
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

afterEach(() => { lang = "en"; rows = []; update.mockReset(); });

/** Render the section and hand back its DOM. */
function render(): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(Section)); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

const { AdminSignInMethodsSection: Section } = await import("./AdminSignInMethodsSection");

const q = (host: HTMLElement, id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLInputElement | null;
const click = (el: HTMLElement | null) => act(() => { el!.click(); });
const type = (el: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
function openEditor(over: Partial<Row> = {}) {
  rows = [row({ label: "Acme SSO", ...over })];
  const r = render();
  click(q(r.host, "admin-connection-edit-c1"));
  click(q(r.host, "admin-connection-advanced-toggle-c1"));
  return r;
}

describe("the connection editor", () => {
  it("shows a delegate the identity fields read-only, with the reason", () => {
    isAdmin = false;
    const { host, unmount } = openEditor();
    for (const f of ["oidc-issuer", "oidc-client-id", "oidc-groups-claim"]) expect(q(host, f)!.readOnly, f).toBe(true);
    for (const f of ["admin-connection-trust-groups-c1", "admin-connection-trust-email-c1"]) expect(q(host, f)!.disabled, f).toBe(true);
    for (const f of ["issuer", "client-id", "groups-claim", "trust-groups", "trust-email"]) {
      expect(q(host, `oidc-admin-only-${f}`)?.textContent, f).toBe(copy("adminConnections.adminOnly"));
    }
    // The rest stays theirs.
    for (const f of ["oidc-label", "oidc-client-secret", "oidc-scopes"]) expect(q(host, f)!.readOnly, f).toBe(false);
    type(q(host, "oidc-label")!, "Renamed");
    click(q(host, "oidc-save"));
    expect(update.mock.calls[0]![0]).toMatchObject({ id: "c1", label: "Renamed", issuer: "https://login.acme.example", clientId: "cid" });
    unmount();
  });

  it("lets a delegate turn trust off", () => {
    isAdmin = false;
    const { host, unmount } = openEditor({ trustGroups: true });
    expect(q(host, "admin-connection-trust-groups-c1")!.disabled).toBe(false);
    unmount();
  });

  it("leaves everything open to an admin", () => {
    isAdmin = true;
    const { host, unmount } = openEditor();
    for (const f of ["oidc-issuer", "oidc-client-id", "oidc-groups-claim"]) expect(q(host, f)!.readOnly, f).toBe(false);
    expect(q(host, "admin-connection-trust-groups-c1")!.disabled).toBe(false);
    expect(q(host, "oidc-admin-only-issuer")).toBeNull();
    unmount();
  });

  it("states a public client when one without a secret moves, and never drops a saved secret silently", () => {
    isAdmin = true;
    for (const [hasSecret, sent] of [[false, { clientSecret: null }], [true, {}]] as const) {
      update.mockReset();
      const { host, unmount } = openEditor({ hasSecret });
      type(q(host, "oidc-client-id")!, "cid-2");
      click(q(host, "oidc-save"));
      const body = update.mock.calls[0]![0] as Record<string, unknown>;
      expect("clientSecret" in body ? { clientSecret: body.clientSecret } : {}, `hasSecret=${hasSecret}`).toEqual(sent);
      unmount();
    }
  });
});
