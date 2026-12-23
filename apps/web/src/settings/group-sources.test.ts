import { describe, it, expect } from "vitest";
import { groupsOffered } from "./group-sources";

// The rule both Members screens share, and that the space screen is wired to it.
describe("groupsOffered", () => {
  it("is true only for a known group source, a group already listed, or a failed answer", () => {
    expect(groupsOffered({ available: false }, false, false)).toBe(false);
    expect(groupsOffered(undefined, false, false)).toBe(false);
    expect(groupsOffered(null, false, false)).toBe(false);
    expect(groupsOffered({ available: true }, false, false)).toBe(true);
    expect(groupsOffered({ available: false }, false, true)).toBe(true);
    expect(groupsOffered(undefined, true, false)).toBe(true);
  });
});
