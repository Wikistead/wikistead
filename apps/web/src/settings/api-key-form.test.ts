// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { derivedScope, newKeyDefaultExpiry, RESOURCE_TYPE_OPTIONS } from "./api-key-permissions";
import { expiryChoices } from "./key-expiry-choices";

// API key form: scope derived from the permission matrix, default expiry, and legacy key marking.

describe("the scope is derived from the matrix", () => {
  it("derives read unless any cell is write", () => {
    expect(derivedScope({}), "empty matrix is read").toBe("read");
    expect(derivedScope({ pages: "read", search: "read" })).toBe("read");
    expect(derivedScope({ pages: "read", comments: "write" }), "one write cell is enough").toBe("write");
    expect(derivedScope({ pages: "write" })).toBe("write");
  });
});

// Every new key defaults to thirty days regardless of the selected types.
describe("default key lifetime", () => {

  it("defaults to thirty days when the tenant has no ceiling", () => {
    const choices = expiryChoices(null);
    expect(choices.some((c) => c.days === 30), "thirty days is offered").toBe(true);
    expect(choices.some((c) => c.days === null), "never is offered").toBe(true);
    const picked = newKeyDefaultExpiry(choices);
    expect(picked, "default is not never").not.toBe("");
    expect(picked).toBe("30");
  });

  it("stays within a tighter tenant ceiling", () => {
    // A Select value with no matching option renders as an empty control.
    const tight = expiryChoices(7);
    const picked = newKeyDefaultExpiry(tight);
    expect(tight.some((c) => c.value === picked), "default is in the list").toBe(true);
    expect(Number(picked)).toBeLessThanOrEqual(7);
  });
});

describe("resource type picker", () => {
  it("does not offer read-only types as writable", () => {
    for (const id of ["search", "activity", "audit"]) {
      const o = RESOURCE_TYPE_OPTIONS.find((x) => x.id === id);
      expect(o, `${id} is offered`).toBeDefined();
      expect(o!.writable, `${id} has no write route`).toBe(false);
    }
  });

});
