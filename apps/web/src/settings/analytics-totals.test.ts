// In unique mode the member total uses the server's period-wide distinct count, since per-day distincts
// do not add up, while guest and anonymous views are always summed.
import { describe, it, expect } from "vitest";
import { analyticsTotals } from "./AnalyticsDashboard";

const daily = [
  { day: "2026-06-10", viewerClass: "member" as const, views: 2 },
  { day: "2026-06-11", viewerClass: "member" as const, views: 2 },
  { day: "2026-06-12", viewerClass: "member" as const, views: 1 },
  { day: "2026-06-10", viewerClass: "guest" as const, views: 4 },
  { day: "2026-06-11", viewerClass: "anon" as const, views: 3 },
];

describe("analyticsTotals", () => {
  it("prefers the server's period-wide distinct over the sum of the days", () => {
    const t = analyticsTotals({ daily, memberUnique: 3 });
    expect(t.member, "distinct members, not the sum of days").toBe(3);
  });

  it("sums guest and anonymous views", () => {
    const t = analyticsTotals({ daily, memberUnique: 3 });
    expect(t.guest).toBe(4);
    expect(t.anon).toBe(3);
  });

  it("falls back to the sum when the server did not answer (raw mode)", () => {
    const t = analyticsTotals({ daily });
    expect(t.member, "raw mode sums the views").toBe(5);
  });

  it("treats a zero distinct count as zero, not as missing", () => {
    expect(analyticsTotals({ daily, memberUnique: 0 }).member).toBe(0);
  });

  it("handles missing data", () => {
    expect(analyticsTotals(null)).toEqual({ member: 0, guest: 0, anon: 0 });
    expect(analyticsTotals(undefined)).toEqual({ member: 0, guest: 0, anon: 0 });
  });
});
