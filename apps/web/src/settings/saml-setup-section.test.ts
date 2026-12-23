// @vitest-environment happy-dom
// The SAML setup form shows the SP entity ID and ACS URL as read-only, copyable values derived from
// this origin, with overrides under an advanced section. IdP metadata (URL or XML) fills the IdP fields.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TenantSamlDTO } from "../data/queries";

const { notify, saveMutate, importMutate, download, state } = vi.hoisted(() => ({
  notify: { success: vi.fn(), error: vi.fn() },
  saveMutate: vi.fn(),
  importMutate: vi.fn(),
  download: vi.fn(async () => true),
  state: { data: null as TenantSamlDTO | null },
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("../data/exportApi", () => ({ downloadSamlSpMetadata: download }));
vi.mock("../data/queries", () => ({
  useTenantSaml: () => ({ data: state.data, isPending: false, isError: false, error: null }),
  useUpdateTenantSaml: () => ({ mutate: saveMutate, isPending: false }),
  useImportSamlMetadata: () => ({ mutate: importMutate, isPending: false }),
}));

const { AdminSamlSection, samlSpDefaults, metadataImportBody, samlImportErrorKey, samlSaveErrorKey } = await import("./AdminSamlSection");

const ORIGIN = window.location.origin;
const DEFAULTS = samlSpDefaults(ORIGIN);
let host: HTMLElement; let root: Root;
const draw = () => {
  host = document.createElement("div"); document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(createElement(AdminSamlSection)); });
};
const $ = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const type = (el: HTMLElement, value: string) => act(() => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  state.data = null;
  for (const f of [notify.success, notify.error, saveMutate, importMutate, download]) f.mockClear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("shows the SP values read-only, filled and copyable", () => {
  it("shows the SP entity ID and ACS URL derived from this origin when unconfigured", () => {
    draw();
    const sp = $("saml-sp-entity")!; const acs = $("saml-acs-url")!;
    expect(sp.tagName).toBe("CODE");
    expect(acs.tagName).toBe("CODE");
    expect(sp.textContent).toBe(`${ORIGIN}/auth/saml/metadata`);
    expect(acs.textContent).toBe(`${ORIGIN}/auth/saml/acs`);
    expect(host.querySelector('input[data-testid="saml-sp-entity"], input[data-testid="saml-acs-url"]')).toBeNull();
    expect($("saml-sp-advanced"), "the override is collapsed by default").toBeNull();
  });

  it("each value has a copy button that copies exactly what is shown", () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    draw();
    act(() => { $("saml-sp-entity-copy")!.click(); });
    act(() => { $("saml-acs-url-copy")!.click(); });
    expect(writeText.mock.calls).toEqual([[DEFAULTS.spEntityId], [DEFAULTS.acsUrl]]);
  });

  it("saving sends the shown SP values, and an override replaces them", () => {
    draw();
    type($("saml-idp-entity")!, "https://idp.example/meta");
    type($("saml-sso-url")!, "https://idp.example/sso");
    act(() => { $("saml-save")!.click(); });
    expect(saveMutate.mock.calls[0]![0]).toMatchObject({ spEntityId: DEFAULTS.spEntityId, acsUrl: DEFAULTS.acsUrl, idpEntityId: "https://idp.example/meta" });

    act(() => { $("saml-sp-advanced-toggle")!.click(); });
    type($("saml-sp-entity-override")!, "urn:custom:sp");
    expect($("saml-sp-entity")!.textContent, "the read-only value follows the override").toBe("urn:custom:sp");
    act(() => { $("saml-save")!.click(); });
    expect(saveMutate.mock.calls[1]![0]).toMatchObject({ spEntityId: "urn:custom:sp", acsUrl: DEFAULTS.acsUrl });
  });

  it("shows a stored non-default value with its override section open", () => {
    state.data = { idpEntityId: "i", ssoUrl: "s", spEntityId: "https://legacy.example", acsUrl: DEFAULTS.acsUrl, attrEmail: null, attrName: null, attrGroups: null, enabled: true, hasCert: true };
    draw();
    expect($("saml-sp-entity")!.textContent).toBe("https://legacy.example");
    expect($("saml-sp-advanced")).not.toBeNull();
  });

  it("the metadata download sends the shown values", () => {
    draw();
    act(() => { $("saml-sp-metadata-download")!.click(); });
    expect(download).toHaveBeenCalledWith("tok", { spEntityId: DEFAULTS.spEntityId, acsUrl: DEFAULTS.acsUrl });
  });
});

describe("IdP metadata import", () => {
  it("pasted XML is sent as xml, a URL as url, and the answer fills the three IdP fields", () => {
    draw();
    type($("saml-metadata-source")!, "  <EntityDescriptor/>");
    act(() => { $("saml-metadata-import")!.click(); });
    expect(importMutate.mock.calls[0]![0]).toEqual({ xml: "<EntityDescriptor/>" });
    const opts = importMutate.mock.calls[0]![1] as { onSuccess: (r: unknown) => void };
    act(() => opts.onSuccess({ idpEntityId: "https://idp.acme/saml", ssoUrl: "https://idp.acme/sso", idpCert: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----" }));
    expect(($("saml-idp-entity") as HTMLInputElement).value).toBe("https://idp.acme/saml");
    expect(($("saml-sso-url") as HTMLInputElement).value).toBe("https://idp.acme/sso");
    expect(($("saml-cert") as HTMLTextAreaElement).value).toContain("BEGIN CERTIFICATE");
    expect(metadataImportBody(" https://idp.acme/metadata ")).toEqual({ url: "https://idp.acme/metadata" });
  });

  it("reports refusals by code", () => {
    expect(samlImportErrorKey("saml_metadata_too_large")).toBe("adminSaml.importTooLarge");
    expect(samlImportErrorKey("ssrf_blocked")).toBe("adminSaml.importUrlRefused");
    expect(samlImportErrorKey("saml_metadata_no_cert")).toBe("adminSaml.importNoCert");
    expect(samlImportErrorKey(undefined)).toBe("adminSaml.importInvalid");
    expect(samlSaveErrorKey("saml_fields_required")).toBe("adminSaml.fieldsRequired");
    expect(samlSaveErrorKey("weird")).toBe("adminSaml.saveFailed");
  });
});
