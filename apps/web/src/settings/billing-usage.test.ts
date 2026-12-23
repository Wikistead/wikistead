// The billing usage section: `allowance: null` means unlimited (not 0), and the screen shows usage
// only, with no prices, cap constants or generic warnings.
import { describe, it, expect } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("Billing usage section", () => {
  it("has the usage copy in both locales", () => {
    for (const loc of [en, ja] as Array<{ billing: Record<string, string> }>) {
      for (const k of ["usageTitle", "usedOf", "usedUnlimited", "resource_ai.tokens", "resource_other"]) {
        expect(loc.billing[k], k).toBeTruthy();
      }
      expect(loc.billing.usedOf).toContain("{{allowance}}");
      expect(loc.billing.usedUnlimited, "unlimited wording has no allowance").not.toContain("{{allowance}}");
    }
  });

  it("has the storage copy in both locales", () => {
    for (const loc of [en, ja] as Array<{ billing: Record<string, string> }>) {
      for (const k of ["storageTitle", "storageLabel", "storageUsedOnly", "storageNearLimitTitle", "storageNearLimit"]) {
        expect(loc.billing[k], k).toBeTruthy();
      }
      expect(loc.billing.storageUsedOnly).toContain("{{used}}");
      expect(loc.billing.storageUsedOnly).not.toBe(loc.billing.usedUnlimited);
    }
  });
});
