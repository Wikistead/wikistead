// API key expiry choices are derived from the tenant's ceiling: every ceiling leaves at least one
// choice, includes the default, and offers nothing longer than the ceiling.
import { describe, it, expect } from "vitest";
import { expiryChoices, defaultExpiry } from "./key-expiry-choices";

const CEILINGS = [null, 0, 1, 2, 3, 7, 8, 30, 89, 90, 91, 365, 400, 3650] as const;

describe("the expiry choices are derived from the ceiling, not filtered by it", () => {
  it.each(CEILINGS)("a ceiling of %s still offers something", (cap) => {
    const choices = expiryChoices(cap);
    expect(choices.length, `no choices at ceiling ${cap}`).toBeGreaterThan(0);
  });

  it.each(CEILINGS)("the default is one of the choices (ceiling %s)", (cap) => {
    const choices = expiryChoices(cap);
    const def = defaultExpiry(cap);
    expect(choices.map((c) => c.value), `default missing at ceiling ${cap}`).toContain(def);
  });

  it.each(CEILINGS)("no choice exceeds the ceiling (%s)", (cap) => {
    for (const c of expiryChoices(cap)) {
      if (cap == null) continue; // no ceiling: "never" and every rung are all fine
      if (c.days === null) throw new Error(`ceiling ${cap} offered "never expires", which the server refuses`);
      expect(c.days, `${c.days} days is over the ${cap}-day ceiling`).toBeLessThanOrEqual(Math.max(1, cap));
    }
  });

  it("offers the ceiling itself", () => {
    expect(expiryChoices(3).map((c) => c.days)).toEqual([3]);
    expect(expiryChoices(2).map((c) => c.days)).toEqual([2]);
    // A ceiling that matches a standard choice is not offered twice.
    expect(expiryChoices(90).map((c) => c.days)).toEqual([7, 30, 90]);
  });

  it("no ceiling keeps 'never' available, and it is the default", () => {
    expect(expiryChoices(null)[0]!.days).toBeNull();
    expect(defaultExpiry(null)).toBe("");
  });

  it("with a ceiling, the default is the longest thing allowed", () => {
    expect(defaultExpiry(3)).toBe("3");
    expect(defaultExpiry(90)).toBe("90");
    expect(defaultExpiry(400)).toBe("400");
  });
});
