// @vitest-environment happy-dom The SAML admin section's state: hidden when the route is not mounted (404),
// an upgrade notice for an unentitled plan (403 with the upgrade marker), otherwise
// the form.
import { describe, it, expect } from "vitest";
import { samlSectionState } from "./AdminSamlSection";
import { apiErrorFrom } from "../data/apiClient";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

const err = (status: number, body: unknown = {}) => ({ isError: true, error: apiErrorFrom(status, "/admin/saml", body) });

describe("samlSectionState", () => {
  it("is hidden when the route is not mounted (404)", () => {
    expect(samlSectionState(err(404, { message: "Not Found" }))).toEqual({ kind: "hidden" });
  });
  it("is locked for an unentitled plan (403 with the upgrade marker)", () => {
    expect(samlSectionState(err(403, { message: "no", code: "saml_not_entitled", upgrade: true }))).toEqual({ kind: "locked" });
  });
  it("shows the form when entitled, with or without data", () => {
    expect(samlSectionState({ isError: false, error: null, data: null })).toEqual({ kind: "form", data: null });
    const dto = {
      idpEntityId: "e", ssoUrl: "s", spEntityId: "sp", acsUrl: "a",
      attrEmail: null, attrName: null, attrGroups: null, enabled: true, hasCert: true,
    };
    expect(samlSectionState({ isError: false, error: null, data: dto })).toEqual({ kind: "form", data: dto });
  });
  it("hides the section on any other failure", () => {
    expect(samlSectionState(err(500)).kind).toBe("hidden");
    expect(samlSectionState({ isError: true, error: new Error("network") }).kind).toBe("hidden");
  });
});

describe("SAML admin section wiring (source checks)", () => {
  it("both locales carry the SAML keys", () => {
    for (const loc of [en, ja] as Array<{ adminAuth: Record<string, string> }>) {
      for (const k of ["methodSaml", "samlLockedTitle", "samlLockedBody", "samlCertKeep", "samlCertRequired"]) {
        expect(loc.adminAuth[k], k).toBeTruthy();
      }
    }
    for (const loc of [en, ja] as unknown as Array<{ adminSaml: Record<string, string> }>) {
      for (const k of ["stepSp", "stepIdp", "downloadMetadata", "advanced", "import", "fieldsRequired", "saveFailed"]) {
        expect(loc.adminSaml?.[k], k).toBeTruthy();
      }
    }
  });
});
