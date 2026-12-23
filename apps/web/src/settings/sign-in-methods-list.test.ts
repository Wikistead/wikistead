// The sign-in method list: its copy exists in both locales, and how each method's badge is classified.
import { describe, it, expect } from "vitest";
import { methodBadge } from "./login-method-badge";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("the sign-in method list copy", () => {
  it("both locales carry the list's own copy", () => {
    for (const loc of [en, ja] as Array<{ signInMethods: Record<string, string> }>) {
      for (const k of ["title", "body", "edit", "notWorking", "policiesTitle", "policiesBody", "advanced",
        "nextStepsTitle", "nextStepTest", "nextStepEnable"]) {
        expect(loc.signInMethods?.[k], k).toBeTruthy();
      }
    }
  });
});

// The badge classifier's rules: effective, blocked by policy, unentitled, or off.
describe("the badge classification", () => {
  const base = { inCeiling: true, configured: true, selected: true, effective: false };
  it("effective wins over everything", () => {
    expect(methodBadge({ ...base, effective: true, inCeiling: false })).toBe("effective");
  });
  it("a method the ceiling excludes reads as blocked by policy, not off", () => {
    expect(methodBadge({ ...base, inCeiling: false })).toBe("byPolicy");
  });
  it("an unentitled selection says so (the data is preserved)", () => {
    expect(methodBadge({ ...base, entitled: false })).toBe("unentitled");
  });
  it("a method nobody selected is simply off", () => {
    expect(methodBadge({ ...base, selected: false })).toBe("off");
  });
});
