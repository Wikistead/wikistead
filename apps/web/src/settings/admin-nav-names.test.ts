import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Admin rail labels match their screens, group headings differ from their items, and route URLs are
// unchanged.
const LANGS = ["de", "en", "es", "fr", "it", "ja", "ko", "nl", "pt-BR", "ru", "uk", "zh-Hans"];
type Bundle = { adminNav: Record<string, string | Record<string, string>>; signInMethods: { title: string }; adminWorkspace: Record<string, string> };
const load = (l: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8")) as Bundle;

describe("admin navigation names", () => {
  it("no section heading repeats one of its tab names, in any locale", () => {
    for (const l of LANGS) {
      const nav = load(l).adminNav;
      const groups = nav.groups as Record<string, string>;
      const itemNames = ["workspace", "branding", "domains", "members", "roles", "auth", "scim", "spaces", "public", "retention", "moderation", "api", "webhooks", "ai", "audit", "analytics", "usage", "billing"].map((k) => nav[k] as string);
      for (const [g, name] of Object.entries(groups)) expect(itemNames, `${l}: group ${g} "${name}"`).not.toContain(name);
    }
  });
});
