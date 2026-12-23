// @vitest-environment happy-dom
// The refusal for giving a role to an identity-provider group must name a plan and offer a way forward.
// Both the note shown before the form is filled in and the 403 toast name the plan from the server's
// requiredPlans.customRoles, and the note ends with the billing link (or "ask an administrator").
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = join(__dirname, "..");
const locales = readdirSync(join(dir, "i18n/locales")).filter((f) => f.endsWith(".json"));

describe("the group-grant upgrade refusal names the plan", () => {
  it("the 12 locales are all checked", () => {
    expect(locales.length).toBe(12);
  });
  it("every locale's groupNeedsUpgrade has {{plan}} and the fallback does not", () => {
    for (const f of locales) {
      const sm = JSON.parse(readFileSync(join(dir, "i18n/locales", f), "utf8")).spaceMembers;
      expect(sm.groupNeedsUpgrade, f).toContain("{{plan}}");
      expect(sm.groupNeedsUpgradeUnnamed, f).toBeTruthy();
      expect(sm.groupNeedsUpgradeUnnamed, f).not.toContain("{{plan}}");
    }
  });
  it("the plan label resolves to Business for the plan the server names (team)", () => {
    const en = JSON.parse(readFileSync(join(dir, "i18n/locales/en.json"), "utf8"));
    expect(en.billing.plan_team).toBe("Business");
  });
});
