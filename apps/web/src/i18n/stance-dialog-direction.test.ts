// Stance confirmation headings match the direction of their body: turning a requirement off is not
// headed as turning it on. Walks STANCE_COPY so new stances are covered.
import { describe, it, expect, beforeAll } from "vitest";
import i18next, { type i18n as I18n } from "i18next";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import { STANCE_COPY } from "../settings/AdminSignInMethodsSection";

let i18n: I18n;

beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    resources: { en: { translation: en }, ja: { translation: ja } },
    lng: "en",
    fallbackLng: "en",
    interpolation: { escapeValue: false },
  });
});

const STANCES = Object.keys(STANCE_COPY) as (keyof typeof STANCE_COPY)[];

describe("stance confirmation headings follow the direction", () => {
  it("has both directions with a heading and body for every stance", () => {
    expect(STANCES.length, "there are fewer stance confirmations than switches").toBeGreaterThanOrEqual(2);
    for (const s of STANCES) {
      expect(Object.keys(STANCE_COPY[s]).sort(), `${s} does not have both directions`).toEqual(["off", "on"]);
      for (const way of ["on", "off"] as const) {
        expect(STANCE_COPY[s][way].title, `${s}/${way} has no heading`).toMatch(/\S/);
        expect(STANCE_COPY[s][way].message, `${s}/${way} has no body`).toMatch(/\S/);
      }
    }
  });

  for (const lng of ["en", "ja"] as const) {
    it(`uses different headings and bodies for on and off in ${lng}`, async () => {
      await i18n.changeLanguage(lng);
      for (const s of STANCES) {
        const on = STANCE_COPY[s].on;
        const off = STANCE_COPY[s].off;
        const [onTitle, offTitle] = [i18n.t(on.title), i18n.t(off.title)];
        const [onBody, offBody] = [i18n.t(on.message), i18n.t(off.message)];

        expect(offTitle, `${s}: switching off is headed the same as switching on (${onTitle})`)
          .not.toBe(onTitle);
        expect(offBody, `${s}: the two directions ask the same question`).not.toBe(onBody);

        // A missing key renders as the key itself.
        for (const said of [onTitle, offTitle, onBody, offBody]) {
          expect(said, "a key resolved to itself").not.toMatch(/^adminAuth\./);
        }
      }
    });
  }

  it("keeps each heading and body in one entry for the same direction", () => {
    for (const s of STANCES) {
      for (const way of ["on", "off"] as const) {
        const entry = STANCE_COPY[s][way];
        expect(Object.keys(entry).sort(), `${s}/${way} is not a heading-and-body pair`)
          .toEqual(["message", "title"]);
        // Both key names carry the direction.
        const marker = way === "on" ? "Enable" : "Disable";
        expect(entry.title, `${s}/${way}'s heading is not the ${way} one`).toContain(marker);
        expect(entry.message, `${s}/${way}'s body is not the ${way} one`).toContain(marker);
      }
    }
  });
});
