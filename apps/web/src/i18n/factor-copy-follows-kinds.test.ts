// Copy that names second-factor kinds lists exactly the kinds the workspace accepts, for every stance.
import { describe, it, expect, beforeAll } from "vitest";
import i18next, { type i18n as I18n } from "i18next";
import {
  factorKindsPhrase, acceptedFactorKinds, factorKindName, factorKindPhrase, ALL_FACTOR_KINDS,
} from "../settings/factor-kind";
import en from "./locales/en.json";
import ja from "./locales/ja.json";

/** Every stance the server can report, including the ones that mean "no narrowing". */
const STANCES = [null, "off", "any", "passkey", "totp"] as const;
let i18n: I18n;

beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    resources: { en: { translation: en }, ja: { translation: ja } },
    lng: "en", fallbackLng: "en", interpolation: { escapeValue: false },
  });
});

describe("the copy names what the workspace accepts", () => {
  for (const lng of ["en", "ja"] as const) {
    for (const stance of STANCES) {
      it(`names exactly the accepted kinds for ${lng} with ${stance ?? "an older server"}`, async () => {
        await i18n.changeLanguage(lng);
        const t = i18n.t.bind(i18n) as never;
        const accepted = acceptedFactorKinds(stance);

        // Each sentence uses the noun shape its grammar needs (set up an app, present a code from it),
        // built through the same call the screen makes.
        const said = [
          ["the interstitial", "setup" as const,
            i18n.t("auth.factorEnrolPrompt", { kinds: factorKindsPhrase(accepted, t, "setup") })],
          ["the account panel", "presented" as const,
            i18n.t("account.factorsDesc", { kinds: factorKindsPhrase(accepted, t, "presented") })],
          // The sign-in chooser has no sentence, and its button labels name the kinds.
          ["the sign-in chooser", "presented" as const,
            accepted.map((k) => i18n.t("auth.factorChoose", { kind: factorKindName(k, t) })).join(" ")],
        ] as const;

        for (const [where, shape, sentence] of said) {
          for (const kind of ALL_FACTOR_KINDS) {
            // Buttons use the bare name, while sentences use the articled phrase ("a passkey").
            const noun = where === "the sign-in chooser" ? factorKindName(kind, t) : factorKindPhrase(kind, t, shape);
            const shouldName = accepted.includes(kind);
            expect(sentence.includes(noun), `${where} ${shouldName ? "omits" : "names"} ${kind} :: ${sentence}`)
              .toBe(shouldName);
          }
          expect(sentence, `${where} left a placeholder`).not.toContain("{{");
        }
      });
    }
  }

  it("says something different for each narrowed stance", async () => {
    await i18n.changeLanguage("ja");
    const t = i18n.t.bind(i18n) as never;
    const say = (s: string | null) =>
      i18n.t("auth.factorEnrolPrompt", { kinds: factorKindsPhrase(acceptedFactorKinds(s), t, "setup") });
    expect(say("passkey")).not.toBe(say("totp"));
    expect(say("any")).not.toBe(say("passkey"));
    // No stance means every kind, matching the interstitial's `accepts()` for older servers.
    expect(say(null)).toBe(say("any"));
  });

  it("never calls an unknown kind an authenticator app, in either shape", async () => {
    // A new kind must fall back to the generic name. Inheriting one of today's names would be wrong.
    for (const lng of ["en", "ja"] as const) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n) as never;
      expect(factorKindName("webauthn-v3", t)).toBe(factorKindName(null, t));
      expect(factorKindName("webauthn-v3", t)).not.toBe(factorKindName("totp", t));
      for (const shape of ["setup", "presented"] as const) {
        expect(factorKindPhrase("webauthn-v3", t, shape)).toBe(factorKindPhrase(null, t, shape));
        expect(factorKindPhrase("webauthn-v3", t, shape)).not.toBe(factorKindPhrase("totp", t, shape));
      }
    }
  });

  it("uses different nouns for the setup and presented shapes", async () => {
    for (const lng of ["en", "ja"] as const) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n) as never;
      expect(factorKindPhrase("totp", t, "setup"),
        `${lng}: what you install and what you present are the same words`)
        .not.toBe(factorKindPhrase("totp", t, "presented"));
      // The label is a third form, for rows rather than sentences. In English the article separates
      // them, and in Japanese the presented form carries \u300c\u306e\u30b3\u30fc\u30c9\u300d.
      expect(factorKindPhrase("totp", t, "presented"), `${lng}: the label leaked into running prose`)
        .not.toBe(factorKindName("totp", t));
    }
  });

  it("does not put a bare label in a sentence", async () => {
    // e.g. \u201cSet up Authenticator app to continue.\u201d The article comes from the locale.
    await i18n.changeLanguage("en");
    const t = i18n.t.bind(i18n) as never;
    for (const [key, shape] of [
      // The sign-in chooser's buttons are labels by design and are checked above.
      ["auth.factorEnrolPrompt", "setup"], ["account.factorsDesc", "presented"],
    ] as const) {
      const sentence = i18n.t(key, { kinds: factorKindsPhrase(["totp"], t, shape) });
      expect(sentence, `${key} still drops the label into prose`).not.toContain(factorKindName("totp", t));
      // The article comes from the locale files.
      expect(factorKindPhrase("totp", t, shape), "the English noun lost its article").toMatch(/^(a|an) /);
    }
  });
});
