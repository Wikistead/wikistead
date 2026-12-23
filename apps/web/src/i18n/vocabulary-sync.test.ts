// The event-type labels in @wikistead/i18n-shared (used by the digest mail) are copies of
// `eventTypes.<type>` in the locale files. This keeps both copies identical.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EVENT_TYPE_LABELS, LANGS, MCP_CONSENT_TEXT, type FeedEventType } from "@wikistead/i18n-shared";

const LOCALES = resolve(import.meta.dirname, "locales");
const read = (lang: string) => JSON.parse(readFileSync(resolve(LOCALES, `${lang}.json`), "utf8")) as Record<string, unknown>;

// Same shape as apps/web's own t(`eventTypes.${type}`) call (WatchListPage.tsx, AccountPage.tsx):
// dot-path resolution against the nested locale JSON.
function atPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), obj);
}

const EVENT_TYPES = Object.keys(EVENT_TYPE_LABELS.en) as FeedEventType[];

describe("shared event-type labels match the locale files", () => {
  it("covers exactly the six event types the digest writes", () => {
    expect(EVENT_TYPES.sort()).toEqual([
      "attachment.confirmed", "comment.created", "page.made_non_public", "page.made_public", "page.published", "page.restored",
    ]);
  });

  it.each(LANGS)("matches the locale JSON exactly for every %s label", (lang) => {
    const json = read(lang);
    for (const type of EVENT_TYPES) {
      const fromJson = atPath(json, `eventTypes.${type}`);
      expect(fromJson, `eventTypes.${type} exists in ${lang}.json`).toBeTypeOf("string");
      expect(EVENT_TYPE_LABELS[lang][type], `${lang}/${type}: shared label vs. the screen's own words`).toBe(fromJson);
    }
  });
});

// The server-rendered MCP consent page names two account screen labels for disconnecting the app.
describe("the MCP consent page uses the account screen's labels", () => {
  it.each(LANGS)("%s", (lang) => {
    const json = read(lang);
    const hint = MCP_CONSENT_TEXT[lang].settingsHint.toLowerCase();
    for (const key of ["accountNav.title", "accountNav.security"]) {
      const label = atPath(json, key);
      expect(label, `${key} exists in ${lang}.json`).toBeTypeOf("string");
      expect(hint, `${lang}: ${key}`).toContain((label as string).toLowerCase());
    }
  });
});
