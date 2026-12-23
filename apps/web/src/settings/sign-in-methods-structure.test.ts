// @vitest-environment happy-dom
// The auth tab's structure on the rendered tree: a "Sign-in methods" section with only entries (add
// button in its header, new form at the top of the list) and a "Security policies" section. Rarely
// used settings fold into each row's "Advanced settings".
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
const copy = (key: string, lang = "en"): string => lookup(bundles[lang], key) as string;

type Row = { id: string; kind: "oidc"; issuer: string; clientId: string; hasSecret: boolean; scopes: string
  redirectUri: string; enabled: boolean; sort: number; label: string | null; preset: string | null
  trustGroups: boolean; subjectPrefix: string | null; groupsClaim: string | null
  mcpEnabled: boolean; mcpEnforceable: boolean };
const row = (over: Partial<Row>): Row => ({
  id: "c1", kind: "oidc", issuer: "https://login.acme.example", clientId: "cid", hasSecret: true,
  scopes: "openid email profile", redirectUri: "", enabled: true, sort: 0, label: "Acme SSO", preset: null,
  trustGroups: false, subjectPrefix: "wcabc_", groupsClaim: null, mcpEnabled: true, mcpEnforceable: true,
  ...over,
});

const state = (over: Record<string, unknown> = {}) => ({ inCeiling: true, configured: true, selected: true, effective: true, ...over });
let rows: Row[] = [];
let platformLabel: string | null = null;
let ssoLapsed = false;
const update = vi.fn();
const create = vi.fn();

// The test sign-in hooks need a QueryClient and a session this harness does not mount.
vi.mock("../data/signInTestApi", () => ({ useStartSignInTest: () => ({ mutate: () => {}, isPending: false }), useSignInTestRefresh: () => {} }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) =>
      (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: "en" },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./AdminSamlSection", () => ({
  AdminSamlSection: () => null,
  samlSectionState: () => ({ kind: "hidden" as const }),
  samlSaveErrorKey: () => "toast.actionFailed",
}));
vi.mock("../ui/MemberSearchInput", () => ({ MemberSearchInput: () => null }));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead", SIGN_IN_RECOVERY_GUIDE: "https://docs.example/recovery" }));
const noopMutation = () => ({ mutate: vi.fn(), isPending: false });
const noQuery = () => ({ data: undefined });
vi.mock("../data/queries", () => ({
  useAdminConnections: () => ({ data: rows, isLoading: false }),
  useCreateConnection: () => ({ mutate: create, isPending: false }),
  useUpdateConnection: () => ({ mutate: update, isPending: false }),
  useDeleteConnection: noopMutation,
  useReorderConnections: noopMutation,
  useLoginMethods: () => ({
    data: {
      methods: {
        "tenant-oidc": state(),
        "platform-oidc": { ...state(), label: platformLabel },
        saml: { ...state({ configured: false, selected: false, effective: false }), entitled: true },
        local: state(),
      },
      ssoRequired: { selected: ssoLapsed, biting: false },
      secondFactorRequired: { selected: true, canEnable: true, entitled: true, stance: "any", stanceRefusals: {}, stanceFloors: { passkey: 2 } },
      canManageStance: true,
      oidcConnectionCap: 10,
    },
  }),
  useUpdatePlatformLogin: noopMutation,
  useUpdateLocalLogin: noopMutation,
  useTenantSaml: () => ({ data: undefined, isPending: false }),
  useUpdateTenantSaml: noopMutation,
  useTestTenantOidc: noopMutation,
  useUpdateSsoRequired: noopMutation,
  useUpdateSecondFactorRequired: noopMutation,
  useUpdateSecondFactorStance: noopMutation,
  useStanceImpact: noQuery,
  useSsoExemptions: () => ({ data: [] }),
  useGrantSsoExemption: noopMutation,
  useRevokeSsoExemption: noopMutation,
  useTenantMemberCandidates: () => ({ candidates: [] }),
  useTenantMemberNames: () => new Map<string, string>(),
}));

afterEach(() => { rows = []; platformLabel = null; ssoLapsed = false; update.mockReset(); create.mockReset(); });

function render(): { host: HTMLElement; rerender: () => void; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const draw = () => act(() => { root.render(createElement(Section)); });
  draw();
  return { host, rerender: draw, unmount: () => { act(() => root.unmount()); host.remove(); } };
}
const $ = (host: ParentNode, id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (el: Element | null) => { expect(el, "the element to click exists").not.toBeNull(); act(() => { (el as HTMLElement).click(); }); };

const { AdminSignInMethodsSection: Section } = await import("./AdminSignInMethodsSection");

describe("entries and policies are two headed sections", () => {
  it("carries only ways in on the sign-in methods list, with policies in their own section", () => {
    rows = [row({})];
    const { host, unmount } = render();
    const methods = $(host, "sign-in-methods")!;
    const policies = $(host, "security-policies")!;
    expect(methods.tagName, "a named section").toBe("SECTION");
    expect(policies.tagName, "a named section").toBe("SECTION");
    expect(methods.querySelector("h3")?.textContent).toBe(copy("signInMethods.title"));
    expect(policies.querySelector("h3")?.textContent).toBe(copy("signInMethods.policiesTitle"));

    const list = $(methods, "sign-in-methods-list")!;
    const entryRows = Array.from(list.children);
    expect(entryRows.length, "the walk found the rows").toBeGreaterThanOrEqual(3);
    for (const r of entryRows) {
      expect(r.hasAttribute("data-method-row"), `${r.getAttribute("data-testid")} is a way in`).toBe(true);
    }
    for (const id of ["sign-in-method-sso-required", "sign-in-method-second-factor-required"]) {
      expect($(methods, id), `${id} is a policy, not a sign-in method`).toBeNull();
      expect($(policies, id), `${id} sits under the policies heading`).not.toBeNull();
    }
    unmount();
  });

  it("the add button is in the methods header, and its form opens as the list's first row", () => {
    rows = [row({ id: "a" }), row({ id: "b" })];
    const { host, unmount } = render();
    const methods = $(host, "sign-in-methods")!;
    const add = $(methods.querySelector("header")!, "admin-connection-add");
    expect(add, "the button sits in the section header, beside the heading").not.toBeNull();
    click(add);
    const list = $(methods, "sign-in-methods-list")!;
    expect(list.firstElementChild?.getAttribute("data-testid"), "the form opens right under the button").toBe("admin-connection-form");
    expect($(host, "security-policies")!.compareDocumentPosition($(host, "admin-connection-form")!) & Node.DOCUMENT_POSITION_PRECEDING,
      "…and never below the policies").toBeTruthy();
    unmount();
  });

  it("shows no MCP switch on a collapsed row and folds advanced settings behind one disclosure", () => {
    rows = [row({ id: "c1" })];
    const { host, unmount } = render();
    const r = $(host, "admin-connection-c1")!;
    for (const id of ["admin-connection-mcp-c1", "oidc-scopes", "oidc-groups-claim", "admin-connection-trust-groups-c1"]) {
      expect($(r, id), `${id} is not on the row's face`).toBeNull();
    }
    click($(r, "admin-connection-edit-c1"));
    expect($(r, "oidc-issuer"), "the basics are in the editor").not.toBeNull();
    expect($(r, "admin-connection-mcp-c1"), "still folded until asked for").toBeNull();
    click($(r, "admin-connection-advanced-toggle-c1"));
    for (const id of ["admin-connection-mcp-c1", "oidc-scopes", "oidc-groups-claim", "admin-connection-trust-groups-c1"]) {
      expect($(r, id), `${id} is inside the disclosure`).not.toBeNull();
    }
    unmount();
  });

  it("keeps the MCP switch in the draft, writing nothing until Save sends it", () => {
    rows = [row({ id: "c1", mcpEnabled: true })];
    const { host, unmount } = render();
    click($(host, "admin-connection-edit-c1"));
    click($(host, "admin-connection-advanced-toggle-c1"));
    click($(host, "admin-connection-mcp-c1"));
    expect(update, "a touch on a draft control sends nothing").not.toHaveBeenCalled();
    click($(host, "oidc-save"));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0]).toMatchObject({ id: "c1", mcpEnabled: false });
    unmount();
  });

  it("the add form folds the groups claim and group trust behind the same disclosure", () => {
    const { host, unmount } = render();
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-custom-oidc"));
    expect($(host, "admin-connection-groups-claim")).toBeNull();
    click($(host, "admin-connection-form-advanced-toggle"));
    expect($(host, "admin-connection-groups-claim")).not.toBeNull();
    expect($(host, "admin-connection-trust-groups")).not.toBeNull();
    unmount();
  });
});

describe("uses one name for the deployment's account and no word that repeats the switch", () => {
  it("a working row draws no selection word beside its switch", () => {
    rows = [row({ id: "on", enabled: true }), row({ id: "off", enabled: false })];
    const { host, unmount } = render();
    const text = $(host, "sign-in-methods")!.textContent ?? "";
    for (const word of ["Not selected", "Selected", "選択中", "未選択"]) {
      expect(text, `"${word}" only repeated the switch`).not.toContain(word);
    }
    expect($(host, "sign-in-method-state"), "the element that drew it is gone").toBeNull();
    unmount();
  });

  it("the deployment's account row reads '{product} account' unless the operator named it", () => {
    const { host, unmount } = render();
    expect($(host, "sign-in-method-platform")!.textContent).toContain("Wikistead account");
    unmount();
    platformLabel = "Acme ID";
    const again = render();
    expect($(again.host, "sign-in-method-platform")!.textContent).toContain("Acme ID");
    expect($(again.host, "sign-in-method-platform")!.textContent).not.toContain("Wikistead account");
    again.unmount();
  });

  it("the lapse reads as a sentence, not a shouted one-word tag", () => {
    ssoLapsed = true;
    const { host, unmount } = render();
    const lapsed = $(host, "sso-required-lapsed")!;
    expect(lapsed.textContent).toBe(copy("adminAuth.ssoRequiredLapsed"));
    expect(lapsed.className).not.toContain("uppercase");
    unmount();
  });
});

describe("a new connection opens with its next steps", () => {
  it("after create, the new row is expanded and says: test, then enable", () => {
    create.mockImplementation((_body: unknown, opts: { onSuccess: (r: { id: string }) => void }) => {
      rows = [row({ id: "fresh", enabled: false })];
      opts.onSuccess({ id: "fresh" });
    });
    const { host, rerender, unmount } = render();
    click($(host, "admin-connection-add"));
    click($(host, "sign-in-preset-custom-oidc"));
    const issuer = $(host, "admin-connection-issuer") as HTMLInputElement;
    const label = $(host, "admin-connection-label") as HTMLInputElement;
    const clientId = $(host, "admin-connection-clientid") as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(issuer, "https://idp.example"); issuer.dispatchEvent(new Event("input", { bubbles: true }));
      setValue.call(label, "Acme"); label.dispatchEvent(new Event("input", { bubbles: true }));
      setValue.call(clientId, "cid"); clientId.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click($(host, "admin-connection-save"));
    rerender();
    expect($(host, "admin-connection-form"), "the form closed").toBeNull();
    expect($(host, "admin-connection-editor-fresh"), "the new row opened on its own").not.toBeNull();
    const steps = $(host, "admin-connection-next-steps-fresh")!;
    expect(steps, "with the steps that remain").not.toBeNull();
    expect($(steps, "next-step-test")!.textContent).toBe(copy("signInMethods.nextStepTest"));
    expect($(steps, "next-step-enable")!.textContent).toBe(copy("signInMethods.nextStepEnable"));
    unmount();
  });

  it("an existing row opened by hand shows no next steps", () => {
    rows = [row({ id: "old", enabled: false })];
    const { host, unmount } = render();
    click($(host, "admin-connection-edit-old"));
    expect($(host, "admin-connection-editor-old")).not.toBeNull();
    expect($(host, "admin-connection-next-steps-old")).toBeNull();
    unmount();
  });
});

describe("no operator commands, no standing danger band", () => {
  it("the confirmations and the domain refusal name no command, in either locale", () => {
    for (const lang of ["en", "ja"]) {
      for (const k of ["adminConnections.confirmLastWayInBody", "adminConnections.confirmStrandedBody", "adminDomains.releaseOperator"]) {
        const s = copy(k, lang);
        expect(s, `${lang} ${k} exists`).toBeTruthy();
        expect(s, `${lang} ${k}`).not.toMatch(/command|コマンド|pnpm|local-admin/i);
      }
    }
  });
});
