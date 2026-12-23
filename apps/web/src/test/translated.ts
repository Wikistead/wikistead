import { expect } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
import { lookup } from "./catalog";

/** Each dotted key has English and Japanese copy, and the Japanese is not the English string. */
export function expectTranslatedToJapanese(keys: string[]): void {
  for (const key of keys) {
    expect(lookup(en, key), `en is missing ${key}`).toBeTruthy();
    expect(lookup(ja, key), `ja is missing ${key}`).toBeTruthy();
    expect(lookup(ja, key), `ja.${key} is still the English string`).not.toBe(lookup(en, key));
  }
}
