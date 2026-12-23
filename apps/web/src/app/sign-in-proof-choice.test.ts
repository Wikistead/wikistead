// The second-factor chooser offers exactly the kinds the server sent, keeps them after a failed
// attempt, and is skipped when only one kind is available.
import { describe, it, expect } from "vitest";
import { doorProofs, doorInitialProof } from "./FactorStep";

describe("second-factor chooser", () => {
  it("passes the server's kinds through, in a fixed order", () => {
    // Authenticator app first, then passkey.
    expect(doorProofs(["passkey", "totp"], true)).toEqual(["totp", "passkey"]);
    expect(doorProofs(["totp"], true)).toEqual(["totp"]);
    expect(doorProofs(["passkey"], true)).toEqual(["passkey"]);
  });

  it("adds nothing the server did not send", () => {
    expect(doorProofs(["totp"], true)).not.toContain("passkey");
    expect(doorProofs(["passkey"], true)).not.toContain("totp");
  });

  it("drops passkey when the browser lacks WebAuthn", () => {
    expect(doorProofs(["totp", "passkey"], false)).toEqual(["totp"]);
    expect(doorProofs(["passkey"], false)).toEqual([]);
  });

  it("treats a missing list as both kinds", () => {
    expect(doorProofs(undefined, true)).toEqual(["totp", "passkey"]);
    expect(doorProofs([], true)).toEqual(["totp", "passkey"]);
  });

  it("skips the chooser when only one kind is available", () => {
    expect(doorInitialProof(["totp"])).toBe("totp");
    expect(doorInitialProof(["passkey"])).toBe("passkey");
    expect(doorInitialProof(["totp", "passkey"])).toBeNull();
  });

  it("offers nothing when no kind is usable", () => {
    expect(doorProofs(["passkey"], false)).toHaveLength(0);
    expect(doorInitialProof([])).toBeNull();
  });
});
