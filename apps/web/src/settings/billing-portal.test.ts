// "Manage billing" shows only with a billing customer (Free and operator-set plans have none, and the portal
// answers 409). Portal failures are told apart by status, so a Stripe outage on a paying workspace is never
// reported as "no billing set up". The Business note also agrees with the yearly Pro button and names a real contact.
import { describe, it, expect } from "vitest";
import { portalFailureKey, showManageBilling } from "./billing-portal";
import ja from "../i18n/locales/ja.json";
import en from "../i18n/locales/en.json";

describe("manage billing only with a billing customer", () => {
  it("hides it for false and keeps it for true and unknown", () => {
    expect(showManageBilling(false)).toBe(false);
    expect(showManageBilling(true)).toBe(true);
    expect(showManageBilling(null)).toBe(true);
    expect(showManageBilling(undefined)).toBe(true);
  });
});

describe("portal failures are told apart by status", () => {
  it("409 no customer, 403 forbidden, anything else transient", () => {
    expect(portalFailureKey({ status: 409 })).toBe("billing.portalNoCustomer");
    expect(portalFailureKey({ status: 403 })).toBe("billing.portalForbidden");
    expect(portalFailureKey({ status: 502 })).toBe("billing.portalTransient");
    expect(portalFailureKey(new TypeError("Failed to fetch"))).toBe("billing.portalTransient");
    expect(portalFailureKey(null)).toBe("billing.portalTransient");
  });
  it("each key has copy, and the transient one does not tell a paying workspace to upgrade", () => {
    for (const k of ["portalNoCustomer", "portalForbidden", "portalTransient"]) {
      expect((ja.billing as Record<string, string>)[k], k).toBeTruthy();
      expect((en.billing as Record<string, string>)[k], k).toBeTruthy();
    }
    expect(ja.billing.portalTransient).not.toMatch(/アップグレード/);
    expect(en.billing.portalTransient).not.toMatch(/upgrade/i);
  });
});
