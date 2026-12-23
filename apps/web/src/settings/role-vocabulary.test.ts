// The space Members tab and the page permissions dialog name roles from the shared role-nouns table.
// Built-in names are localized, while custom role names are shown exactly as written.
import { describe, it, expect } from "vitest";
import { CAP_NOUN, capNoun } from "./role-nouns";

describe("shared role vocabulary", () => {
  it("has a noun for every capability and passes unknown values through", () => {
    expect(Object.keys(CAP_NOUN).sort()).toEqual(["comment", "delete", "edit", "manage", "manageAccess", "moderate", "settings", "share", "view"].sort());
    expect(capNoun("manage")).toBe("manager");
    expect(capNoun("proofreader"), "custom role name unchanged").toBe("proofreader");
  });
});
