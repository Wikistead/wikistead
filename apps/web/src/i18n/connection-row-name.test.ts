// Rows in the account "Link sign-in methods" list are named by method. They never reuse the sign-in button's
// "Sign in with …" wording, which would clash with the row's "Link" button.
import { describe, it, expect, beforeAll } from "vitest";
import i18n from "i18next";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import { connectionName, connectionButtonText, type LoginConnection } from "../app/LoginScreen";

const VERB: Record<string, RegExp> = { en: /sign in|continue with/i, ja: /サインイン|続行/ };

describe("link list row names", () => {
  beforeAll(async () => {
    await i18n.init({ lng: "en", fallbackLng: false, resources: { en: { translation: en }, ja: { translation: ja } } });
  });

  for (const lng of ["en", "ja"] as const) {
    it(`gives ${lng} unlabelled OIDC, platform and SAML rows no sign-in verb`, async () => {
      await i18n.changeLanguage(lng);
      const t = (k: string, o?: Record<string, string>) => i18n.t(k, o);
      for (const kind of ["oidc", "platform", "saml"]) {
        const conn: LoginConnection = { id: "c", kind, label: null, brand: null };
        const name = connectionName(conn, t, "Wikistead");
        expect(name, `${lng}/${kind}: an interpolation left unfilled`).not.toContain("{{");
        expect(name, `${lng}/${kind}: unresolved key`).not.toMatch(/^auth\./);
        expect(name, `${lng}/${kind}: the row must not read as the sign-in button`).not.toMatch(VERB[lng]!);
        // The button wording does carry the verb.
        expect(connectionButtonText(conn, t, "Wikistead")).toMatch(VERB[lng]!);
      }
    });
  }

  it("prefers a preset brand, then the admin's label", () => {
    const t = (k: string) => k;
    expect(connectionName({ id: "c", kind: "oidc", label: "Authentik", brand: null }, t, "Wikistead")).toBe("Authentik");
    expect(connectionName({ id: "c", kind: "oidc", label: null, brand: "google" }, t, "Wikistead")).toBe("Google");
    expect(connectionName({ id: "c", kind: "oidc", label: "ignored", brand: "github" }, t, "Wikistead")).toBe("GitHub");
  });
});
