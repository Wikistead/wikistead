import { describe, it, expect } from "vitest";
import { linkHref } from "./decorations";

// An image inside a link is still a link: the href comes from the link's destination. Picking the image's own `](…)` is the trap.
describe("linkHref with an image in the label", () => {
  it("reads the link's own destination", () => {
    expect(linkHref("[![pic](wks-attachment:a1)](https://example.com/t)")).toBe("https://example.com/t");
    expect(linkHref("[see ![pic](https://img.example/x.png) here](</p/a b>)")).toBe("/p/a b");
  });
  it("still refuses a script destination, and never falls back to the image's address", () => {
    expect(linkHref("[![pic](https://img.example/x.png)](javascript:alert(1))")).toBeNull();
    expect(linkHref("[![pic](https://img.example/x.png)]")).toBeNull();
  });
});
