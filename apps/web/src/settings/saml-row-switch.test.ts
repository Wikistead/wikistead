// @vitest-environment happy-dom
// The SAML row switch on the sign-in methods list sends `{ enabled }` alone, reports refusals by code,
// and answers confirm_required with the "last way in" dialog before retrying with `confirm: true`.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { apiErrorFrom } from "../data/apiClient";
import { lookup } from "../test/catalog";

const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8"));
const copy = (key: string): string | undefined => lookup(en, key) as string | undefined;

const { notify, samlMutate } = vi.hoisted(() => ({
  notify: { success: vi.fn(), error: vi.fn() },
  samlMutate: vi.fn<(body: Record<string, unknown>, opts: { onSuccess?: () => void; onError?: (e: unknown) => void }) => void>(),
}));
// The test sign-in hooks need a QueryClient and a session this harness does not mount.
vi.mock("../data/signInTestApi", () => ({ useStartSignInTest: () => ({ mutate: () => {}, isPending: false }), useSignInTestRefresh: () => {} }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, v?: Record<string, string>) => (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""), i18n: { language: "en" } }),
}));
vi.mock("../ui/toast", () => ({ notify }));
// The real SAML section is rendered: the last cases expand the row and save the form.
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("../data/exportApi", () => ({ downloadSamlSpMetadata: vi.fn(async () => true) }));
vi.mock("../ui/MemberSearchInput", () => ({ MemberSearchInput: () => null }));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead", SIGN_IN_RECOVERY_GUIDE: "https://docs.example/admin/sign-in-methods/#recovery" }));

const samlDto = {
  idpEntityId: "https://idp.example/meta", ssoUrl: "https://idp.example/sso", spEntityId: "sp", acsUrl: "acs",
  attrEmail: null, attrName: null, attrGroups: null, enabled: false, hasCert: true,
};
const noopMutation = () => ({ mutate: vi.fn(), isPending: false });
const noQuery = () => ({ data: undefined });
vi.mock("../data/queries", () => ({
  useAdminConnections: () => ({ data: [], isLoading: false }),
  useCreateConnection: noopMutation, useUpdateConnection: noopMutation, useDeleteConnection: noopMutation, useReorderConnections: noopMutation,
  useLoginMethods: noQuery, useUpdatePlatformLogin: noopMutation, useUpdateLocalLogin: noopMutation,
  useTenantSaml: () => ({ data: samlDto, isPending: false, isError: false, error: null }),
  useUpdateTenantSaml: () => ({ mutate: samlMutate, isPending: false }),
  useImportSamlMetadata: noopMutation,
  useTestTenantOidc: noopMutation, useUpdateSsoRequired: noopMutation, useUpdateSecondFactorRequired: noopMutation,
  useUpdateSecondFactorStance: noopMutation, useStanceImpact: noQuery, useSsoExemptions: noQuery,
  useGrantSsoExemption: noopMutation, useRevokeSsoExemption: noopMutation, useTenantMemberCandidates: noQuery,
  useTenantMemberNames: () => new Map<string, string>(),
}));

const { AdminSignInMethodsSection: Section } = await import("./AdminSignInMethodsSection");

let host: HTMLElement; let unmount: () => void;
beforeEach(() => {
  samlMutate.mockReset(); notify.error.mockReset(); notify.success.mockReset();
  samlDto.enabled = false;
  host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(Section)); });
  unmount = () => { act(() => root.unmount()); host.remove(); };
});
afterEach(() => unmount());

const toggle = () => act(() => { (host.querySelector('[data-testid="sign-in-method-saml-toggle"]') as HTMLElement).click(); });
const refuse = (status: number, body: Record<string, unknown>) => {
  const [, opts] = samlMutate.mock.calls.at(-1)!;
  act(() => opts.onError?.(apiErrorFrom(status, "/admin/saml", body)));
};

describe("the SAML row switch", () => {
  it("sends only { enabled }, so the stored IdP and SP fields are kept", () => {
    toggle();
    expect(samlMutate).toHaveBeenCalledTimes(1);
    expect(samlMutate.mock.calls[0]![0]).toEqual({ enabled: true });
  });

  it("reports a refusal by its code, not the OIDC-only connection-test message", () => {
    toggle();
    refuse(400, { code: "saml_cert_required", message: "x" });
    expect(notify.error).toHaveBeenLastCalledWith(copy("adminAuth.samlCertRequired"));
    toggle();
    refuse(400, { code: "saml_fields_required", message: "x" });
    expect(notify.error).toHaveBeenLastCalledWith(copy("adminSaml.fieldsRequired"));
    toggle();
    refuse(500, { message: "boom" });
    expect(notify.error).toHaveBeenLastCalledWith(copy("adminSaml.saveFailed"));
    for (const [msg] of notify.error.mock.calls) expect(msg).not.toBe(copy("adminAuth.saveFailed"));
    expect(copy("adminSaml.fieldsRequired"), "the copy key resolves").toBeTruthy();
  });

  it("confirm_required opens the last-way-in dialog and retries with confirm: true", () => {
    samlDto.enabled = true;
    unmount();
    host = document.createElement("div"); document.body.appendChild(host);
    const root = createRoot(host);
    act(() => { root.render(createElement(Section)); });
    unmount = () => { act(() => root.unmount()); host.remove(); };

    toggle();
    expect(samlMutate.mock.calls[0]![0]).toEqual({ enabled: false });
    refuse(409, { code: "confirm_required", remainingKind: "oidc", message: "x" });
    expect(notify.error, "no error toast").not.toHaveBeenCalled();
    const confirm = document.querySelector('[data-testid="admin-last-way-in-confirm"]') as HTMLElement | null;
    expect(confirm, "the dialog opened").not.toBeNull();
    act(() => { confirm!.click(); });
    expect(samlMutate).toHaveBeenCalledTimes(2);
    expect(samlMutate.mock.calls[1]![0]).toEqual({ enabled: false, confirm: true });
  });

  it("the expanded form's save uses the same dialog and retries with confirm: true", () => {
    act(() => { (host.querySelector('[data-testid="sign-in-method-saml-edit"]') as HTMLElement).click(); });
    act(() => { (host.querySelector('[data-testid="saml-save"]') as HTMLElement).click(); });
    expect(samlMutate).toHaveBeenCalledTimes(1);
    expect(samlMutate.mock.calls[0]![0]).toMatchObject({ idpEntityId: samlDto.idpEntityId, enabled: false });
    expect(samlMutate.mock.calls[0]![0]).not.toHaveProperty("confirm");
    refuse(409, { code: "confirm_required", remainingKind: "oidc", message: "x" });
    expect(notify.error, "no error toast").not.toHaveBeenCalled();
    act(() => { (document.querySelector('[data-testid="admin-last-way-in-confirm"]') as HTMLElement).click(); });
    expect(samlMutate).toHaveBeenCalledTimes(2);
    expect(samlMutate.mock.calls[1]![0]).toMatchObject({ idpEntityId: samlDto.idpEntityId, enabled: false, confirm: true });
  });

  it("members_stranded from the form opens the stranded dialog, not an error toast", () => {
    act(() => { (host.querySelector('[data-testid="sign-in-method-saml-edit"]') as HTMLElement).click(); });
    act(() => { (host.querySelector('[data-testid="saml-save"]') as HTMLElement).click(); });
    refuse(409, { code: "members_stranded", strandedSubs: ["u1"], message: "x" });
    expect(notify.error).not.toHaveBeenCalled();
    act(() => { (document.querySelector('[data-testid="admin-members-stranded-confirm"]') as HTMLElement).click(); });
    expect(samlMutate.mock.calls[1]![0]).toMatchObject({ confirm: true });
  });
});
