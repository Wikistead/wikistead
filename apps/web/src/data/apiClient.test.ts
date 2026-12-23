// apiErrorFrom maps a server error body to ApiError fields, including malformed and non-JSON bodies.
import { describe, it, expect } from "vitest";
import { apiErrorFrom, ApiError } from "./apiClient";

describe("apiErrorFrom error-body capture", () => {
  it("captures code + upgrade from an entitlement-denial body", () => {
    const err = apiErrorFrom(403, "/api-keys", { statusCode: 403, code: "api_not_entitled", upgrade: true, message: "not on this plan" });
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe("api_not_entitled");
    expect(err.upgrade).toBe(true);
    expect(err.message).toBe("not on this plan"); // server message preferred
  });

  it("leaves code/upgrade undefined for a body without them", () => {
    const err = apiErrorFrom(404, "/pages/x", { error: "not found" });
    expect(err.code).toBeUndefined();
    expect(err.upgrade).toBeUndefined();
    expect(err.message).toBe("API 404 for /pages/x"); // generic fallback (no message field)
  });

  it("only honors upgrade === true", () => {
    expect(apiErrorFrom(403, "/x", { upgrade: "yes" }).upgrade).toBeUndefined();
    expect(apiErrorFrom(403, "/x", { upgrade: false }).upgrade).toBeUndefined();
  });

  it("handles a non-object body (HTML error page or null)", () => {
    expect(apiErrorFrom(502, "/x", "<html>bad gateway</html>").message).toBe("API 502 for /x");
    expect(apiErrorFrom(500, "/x", null).code).toBeUndefined();
  });

  it("lifts remainingKind from a confirm_required body", () => {
    const err = apiErrorFrom(409, "/admin/connections/x", { statusCode: 409, code: "confirm_required", remainingKind: "oidc", message: "…" });
    expect(err.code).toBe("confirm_required");
    expect(err.remainingKind).toBe("oidc");
    expect(err.strandedSubs).toBeUndefined();
  });

  it("lifts strandedSubs from a members_stranded body", () => {
    const err = apiErrorFrom(409, "/admin/connections/x", { error: "Conflict", code: "members_stranded", strandedSubs: ["a", "b"], message: "…" });
    expect(err.code).toBe("members_stranded");
    expect(err.strandedSubs).toEqual(["a", "b"]);
    expect(err.remainingKind).toBeUndefined();
  });

  it("ignores a malformed strandedSubs (not an array of strings)", () => {
    expect(apiErrorFrom(409, "/x", { code: "members_stranded", strandedSubs: "not-an-array" }).strandedSubs).toBeUndefined();
    expect(apiErrorFrom(409, "/x", { code: "members_stranded", strandedSubs: [1, 2] }).strandedSubs).toBeUndefined();
  });

  // The `seat_floor` error carries the member counts its message (seatsFloorError) shows.
  it("lifts activeMemberCount/mustRemove from a seat_floor body", () => {
    const err = apiErrorFrom(400, "/billing/seats", {
      error: "Bad Request",
      message: "this workspace has 5 active member(s); remove 2 more before lowering to 3 seat(s)",
      code: "seat_floor",
      activeMemberCount: 5,
      mustRemove: 2,
    });
    expect(err.code).toBe("seat_floor");
    expect(err.activeMemberCount).toBe(5);
    expect(err.mustRemove).toBe(2);
  });

  it("ignores a malformed activeMemberCount/mustRemove (not numbers)", () => {
    const err = apiErrorFrom(400, "/billing/seats", { code: "seat_floor", activeMemberCount: "5", mustRemove: "2" });
    expect(err.activeMemberCount).toBeUndefined();
    expect(err.mustRemove).toBeUndefined();
  });
});
