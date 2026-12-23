// The server reserves the built-in role names as every locale shows them (packages/i18n-shared
// BUILTIN_ROLE_DISPLAY_NAMES). That copy must be the words the screen actually shows, or a renamed
// translation would leave the old word reserved and the new one free.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILTIN_ROLE_DISPLAY_NAMES, LANGS } from "@wikistead/i18n-shared";

describe("reserved built-in role names match the locale files", () => {
  it.each(LANGS)("%s", (lang) => {
    const json = JSON.parse(readFileSync(resolve(import.meta.dirname, `locales/${lang}.json`), "utf8")) as { roleNames: Record<string, string> };
    expect(BUILTIN_ROLE_DISPLAY_NAMES[lang]).toEqual(json.roleNames);
  });
});
