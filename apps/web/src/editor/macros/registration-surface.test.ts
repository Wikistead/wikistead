// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { DEFAULT_DECLARED, declaredCapabilities } from "./macro-sdk";
import { ALLOWED_CAPABILITIES } from "./macro-registry";

// Undeclared macros receive the first-party defaults, including `host-embed`, which a declaring macro
// cannot request. That is safe only while every `registerMacro` caller is first-party code.
describe("macro registration call sites", () => {

  it("gives host-embed to undeclared macros but not to declaring ones", () => {
    expect(DEFAULT_DECLARED, "an undeclared macro still gets host-embed").toContain("host-embed");
    expect(ALLOWED_CAPABILITIES.has("host-embed"), "and a declaring one still cannot ask for it").toBe(false);
  });

  it("hands out the defaults when nothing is declared", () => {
    expect(declaredCapabilities({}).has("host-embed")).toBe(true);
    expect(declaredCapabilities({ capabilities: ["theme"] }).has("host-embed"), "declaring narrows it").toBe(false);
  });
});
