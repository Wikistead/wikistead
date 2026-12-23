// Plan grants on the billing tab: the grant line, "Subscribe to continue" for a dated unpaid Pro grant,
// and the voucher field only where a redemption can succeed.
import { describe, it, expect } from "vitest";
import { grantLine, offersGrantSubscribe, offersVoucher } from "./AdminBillingTab";
import type { BillingGrant } from "../data/queries";
import en from "../i18n/locales/en.json";

const NOW = Date.parse("2027-01-10T00:00:00Z");
const t = (k: string | string[], o?: Record<string, unknown>) => {
  const key = (Array.isArray(k) ? k[0]! : k).replace(/^billing\./, "");
  let s = (en.billing as Record<string, string>)[key] ?? key;
  for (const [n, v] of Object.entries(o ?? {})) s = s.replace(`{{${n}}}`, String(v));
  return s;
};
const g = (o: Partial<BillingGrant>): BillingGrant => ({ plan: "pro", seats: 5, endsAt: "2027-01-20T23:59:59.999Z", lapsesAt: "2027-01-27T23:59:59.999Z", source: "voucher", paidPlan: "free", ...o });

describe("grantLine", () => {
  it("formats dated, open-ended and ended grants", () => {
    expect(grantLine(g({}), t, "en-US", NOW)).toBe("Pro until Jan 20, 2027 (voucher)");
    expect(grantLine(g({ endsAt: null, lapsesAt: null, source: "operator", plan: "team", seats: null }), t, "en-US", NOW)).toBe("Business with no end date (complimentary)");
    expect(grantLine(g({ endsAt: "2027-01-05T00:00:00Z", lapsesAt: "2027-01-12T00:00:00Z" }), t, "en-US", NOW))
      .toBe("Pro ended on Jan 5, 2027. Its features stay until Jan 12, 2027; after that the workspace moves to the plan it pays for.");
  });
});

describe("Grant actions on the billing tab", () => {
  it("offers Subscribe to continue for a running dated Pro grant with no subscription", () => {
    expect(offersGrantSubscribe(g({}), NOW)).toBe(true);
    expect(offersGrantSubscribe(g({ endsAt: null }), NOW)).toBe(false); // a forever grant offers no checkout
    expect(offersGrantSubscribe(g({ plan: "team", seats: null }), NOW)).toBe(false); // Business is contact-sales
    expect(offersGrantSubscribe(g({ paidPlan: "pro" }), NOW)).toBe(false); // already paying
    expect(offersGrantSubscribe(g({ endsAt: "2027-01-05T00:00:00Z" }), NOW)).toBe(false); // already ended
    expect(offersGrantSubscribe(null, NOW)).toBe(false);
  });
  it("offers the voucher field on Free or after a grant ends", () => {
    expect(offersVoucher("free", null, NOW)).toBe(true);
    expect(offersVoucher("pro", null, NOW)).toBe(false);
    expect(offersVoucher("pro", g({}), NOW)).toBe(false);
    expect(offersVoucher("pro", g({ endsAt: "2027-01-05T00:00:00Z" }), NOW)).toBe(true);
    expect(offersVoucher("pro", g({ endsAt: null }), NOW)).toBe(false);
  });
});
