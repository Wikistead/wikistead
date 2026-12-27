// A display name is user-supplied and must land in the comment text exactly as written.
import { describe, expect, it } from "vitest";
import { insertMention, toStoredMentions, withMentionNames } from "./mention-nav";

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

describe("a picked name with spaces", () => {
  const picked = new Map([["@Bob Builder", { tag: "@BobBuilder", sub: "u2" }], ["@Bob", { tag: "@Bob", sub: "u1" }]]);

  it("is shown as written and stored as the tag", () => {
    const shown = insertMention("hi @bo", "Bob Builder");
    expect(shown).toBe("hi @Bob Builder ");
    expect(toStoredMentions(shown.trim(), picked)).toEqual({ body: "hi @BobBuilder", mentions: ["u2"] });
  });

  it("does not mention the shorter name inside the longer one", () => {
    expect(toStoredMentions("@Bob and @Bob Builder", picked)).toEqual({ body: "@Bob and @BobBuilder", mentions: ["u2", "u1"] });
    expect(toStoredMentions("@Bobby", picked)).toEqual({ body: "@Bobby", mentions: [] });
  });

  it("is shown again from the stored body", () => {
    expect(withMentionNames("hi @BobBuilder, a@BobBuilder", { bobbuilder: "Bob Builder" })).toBe("hi @Bob Builder, a@BobBuilder");
  });
});
