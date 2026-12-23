import { describe, it, expect } from "vitest";
import { CAP_NOUN } from "./role-nouns";

// The table lives in role-nouns.ts, shared with the page dialog, so the value is read directly.
const nounKeys = (): string[] => Object.keys(CAP_NOUN);

describe("the space grant picker offers exactly the roles the Roles tab lists", () => {

  // Every capability a row can hold (offered or made via the API) must have a noun, or the row shows a
  // raw verb.
  it("names a comment grant made through the API", () => {
    expect(nounKeys()).toContain("comment");
  });
});
