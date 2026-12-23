// @vitest-environment happy-dom
// (routes.tsx reads `window.location` at module scope, so importing it needs a document.)
import { describe, it, expect } from "vitest";
import { openSpaceForPageDecision } from "./routes";

describe("openSpaceForPageDecision", () => {
  it("applies the page's space the first time the page is seen", () => {
    expect(openSpaceForPageDecision(undefined, "page-1", "space-a"))
      .toEqual({ apply: true, appliedFor: "page-1", spaceId: "space-a" });
  });

  // A background refetch re-fires the effect, and re-applying would override the sidebar's own selection.
  it("does nothing when the effect re-fires for the same page", () => {
    expect(openSpaceForPageDecision("page-1", "page-1", "space-a")).toEqual({ apply: false });
  });

  it("applies the new page's space after navigation", () => {
    expect(openSpaceForPageDecision("page-1", "page-2", "space-b"))
      .toEqual({ apply: true, appliedFor: "page-2", spaceId: "space-b" });
  });

  it("does nothing until the page's space has loaded", () => {
    expect(openSpaceForPageDecision(undefined, "page-1", undefined)).toEqual({ apply: false });
    expect(openSpaceForPageDecision("page-1", "page-2", undefined)).toEqual({ apply: false });
  });

  it("distinguishes the first visit from a re-fire", () => {
    const first = openSpaceForPageDecision(undefined, "page-1", "space-a");
    const reFire = openSpaceForPageDecision("page-1", "page-1", "space-a");
    expect(first.apply, "first visit should apply").toBe(true);
    expect(reFire.apply).toBe(false);
  });
});
