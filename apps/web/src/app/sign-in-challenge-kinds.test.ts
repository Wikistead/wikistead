// The second-factor challenge offers exactly the factor kinds the member has enrolled: no more
// (disclosure), no fewer (lock-out). The full passkey flow is covered by `passkey-only-sign-in.spec.ts`.
import { describe, it, expect } from "vitest";
import { ALL_FACTOR_KINDS } from "../settings/factor-kind";
import { doorProofs } from "./FactorStep";

describe("second-factor challenge", () => {
  it("offers every kind the server reports and nothing else", () => {
    for (const kind of ALL_FACTOR_KINDS) {
      expect(doorProofs([kind], true), `${kind} not offered`).toEqual([kind]);
      const others = ALL_FACTOR_KINDS.filter((k) => k !== kind);
      for (const other of others) {
        expect(doorProofs([kind], true), `${other} offered but not enrolled`).not.toContain(other);
      }
    }
    expect(doorProofs([...ALL_FACTOR_KINDS], true).sort()).toEqual([...ALL_FACTOR_KINDS].sort());
  });
});
