// The second-factor kinds offered for enrolment are those the tenant accepts and the browser supports.
// The sign-in step and the account panel both use the shared predicates from factor-kind.ts. This only
// hides options. The server still accepts and flags such enrolments.
import { describe, it, expect, afterEach, vi } from "vitest";
import { acceptedFactorKinds, browserCanUseFactorKind, ALL_FACTOR_KINDS } from "./factor-kind";

/** What the panel's `canAdd` computes, using the real predicates. */
const offered = (stance: string | null) =>
  ALL_FACTOR_KINDS.filter((k) => acceptedFactorKinds(stance).includes(k) && browserCanUseFactorKind(k));

const withWebAuthn = () => vi.stubGlobal("window", { PublicKeyCredential: class {} });
const withoutWebAuthn = () => vi.stubGlobal("window", {});
afterEach(() => vi.unstubAllGlobals());

describe("offered factor kinds", () => {
  for (const stance of [null, "off", "any", "passkey", "totp"] as const) {
    it(`offers the accepted set in a WebAuthn browser (${stance ?? "no stance"})`, () => {
      withWebAuthn();
      expect(offered(stance)).toEqual(acceptedFactorKinds(stance).filter((k) => ALL_FACTOR_KINDS.includes(k as never)));
    });

    it(`drops unsupported kinds without WebAuthn (${stance ?? "no stance"})`, () => {
      withoutWebAuthn();
      const capable: readonly string[] = ALL_FACTOR_KINDS.filter((k) => browserCanUseFactorKind(k));
      expect(offered(stance)).toEqual(acceptedFactorKinds(stance).filter((k) => capable.includes(k)));
    });
  }

  it("browserCanUseFactorKind depends on WebAuthn availability", () => {
    withWebAuthn();
    const withApi = ALL_FACTOR_KINDS.filter((k) => browserCanUseFactorKind(k));
    withoutWebAuthn();
    const withoutApi = ALL_FACTOR_KINDS.filter((k) => browserCanUseFactorKind(k));
    expect(withApi, "all kinds with WebAuthn").toEqual([...ALL_FACTOR_KINDS]);
    expect(withoutApi.length, "fewer kinds without WebAuthn").toBeLessThan(withApi.length);
    expect(withoutApi.length, "TOTP needs no browser API").toBeGreaterThan(0);
    expect(browserCanUseFactorKind("passkey"), "passkey needs WebAuthn").toBe(false);
  });

  it("offers every kind when the stance is unrestricted", () => {
    withWebAuthn();
    expect(offered("any")).toEqual([...ALL_FACTOR_KINDS]);
    expect(offered(null), "no stance reported (older server)").toEqual([...ALL_FACTOR_KINDS]);
  });
});
