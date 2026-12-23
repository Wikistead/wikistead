// A display name is user-supplied and must land in the comment text exactly as written.
import { describe, expect, it } from "vitest";
import { insertMention } from "./mention-nav";

describe("insertMention", () => {
  it("replaces the half-typed query with the name", () => {
    expect(insertMention("hi @al", "alice")).toBe("hi @alice ");
  });
  for (const name of ["a$&b", "a$'b", "a$`b", "a$$b", "a$1b"]) {
    it(`writes ${name} as typed`, () => {
      expect(insertMention("hi @a", name)).toBe(`hi @${name} `);
    });
  }
});
