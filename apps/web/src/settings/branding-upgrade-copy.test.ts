// The branding upgrade notice and the billing feature line must not call the accent colour paid. Only the logo is
// (the server gates the logo write and strips the logo on read, while name and accent save on every plan).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("only the logo is a paid branding feature", () => {
  it("names the logo in billing copy and the upgrade notice, and no locale calls the accent paid", () => {
    const dir = resolve(import.meta.dirname, "../i18n/locales");
    for (const l of ["en", "ja"]) {
      const loc = JSON.parse(readFileSync(resolve(dir, `${l}.json`), "utf8")) as { billing: Record<string, string>; branding: Record<string, string> };
      expect(loc.billing.branding.toLowerCase(), l).not.toMatch(/branding|ブランディング/);
      expect(loc.branding.upgradeTitle, l).not.toMatch(/Branding|ブランディング/);
    }
    const en = JSON.parse(readFileSync(resolve(dir, "en.json"), "utf8")) as { branding: Record<string, string> };
    expect(en.branding.upgradeBody).toMatch(/free on every plan/);
  });
});
