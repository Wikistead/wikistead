import { describe, it, expect } from "vitest";
import { spaceAnalyticsQuery } from "./queries";

// spaceAnalyticsQuery sends only non-empty params, and `unique` as the literal 'true'.
describe("spaceAnalyticsQuery", () => {
  it("omits every empty param", () => {
    expect(spaceAnalyticsQuery({})).toBe("");
    expect(spaceAnalyticsQuery({ viewerClass: "member" })).toBe("viewerClass=member");
  });

  it("serialises period / class filters and encodes values", () => {
    const q = new URLSearchParams(spaceAnalyticsQuery({ from: "2026-07-01", to: "2026-07-31", viewerClass: "guest" }));
    expect(q.get("from")).toBe("2026-07-01");
    expect(q.get("to")).toBe("2026-07-31");
    expect(q.get("viewerClass")).toBe("guest");
  });

  it("maps unique=true to the literal the endpoint checks and omits false or undefined", () => {
    expect(new URLSearchParams(spaceAnalyticsQuery({ unique: true })).get("unique")).toBe("true");
    expect(spaceAnalyticsQuery({ unique: false })).toBe("");
    expect(spaceAnalyticsQuery({})).not.toContain("unique");
  });
});
